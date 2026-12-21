/** Windows 桌面宿主的本地 RPC 管道，值为父进程创建的本地管道名。 */
import {
	accepts,
	branchLease,
	connectRoot,
	inspectInput,
	invalidate,
	readReceipts,
	transfer,
} from "@oh-my-pi/pi-tui/driver/ownership";
import { isRecord } from "@oh-my-pi/pi-utils";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { messagesPage } from "./desktop-messages";
import { pasteAction } from "./desktop-paste";
import { queueAction, queueSnapshot } from "./desktop-queue";
import { sideAction, sideSnapshot } from "./desktop-side";
import { statusSnapshot } from "./desktop-status";
import { createAgentHubRuntime } from "./modes/agent-hub-runtime";
import type { InteractiveMode } from "./modes/interactive-mode";

type RpcErrorCode = "denied" | "invalid_request" | "internal";

class RpcError extends Error {
	readonly code: RpcErrorCode;
	constructor(code: RpcErrorCode, message: string) {
		super(message);
		this.code = code;
	}
}

const READ_ONLY_OPS = new Set(["binding", "list", "messages", "receipts"]);
const WRITE_OPS = new Set(["queue", "side", "paste", "send", "transfer"]);

function requestId(msg: Record<string, unknown>): string | number | undefined {
	const id = msg.id;
	return typeof id === "string" || (typeof id === "number" && Number.isFinite(id)) ? id : undefined;
}

function errorPayload(error: unknown): { error: string; code: RpcErrorCode } {
	if (error instanceof RpcError) return { error: error.message, code: error.code };
	return { error: "宿主拒绝了请求", code: "internal" };
}

async function desktop(mode: InteractiveMode, op: "messages" | "queue" | "side" | "paste", binding: unknown, action: unknown) {
	const root = mode.sessionManager.getSessionId();
	const sameRoot = () => !mode.collabGuest && !mode.approvalOwnsComposer && mode.sessionManager.getSessionId() === root;
	const current = () => sameRoot() && accepts(binding);
	if (!isRecord(binding) || binding.approval !== "" || !current()) return { accepted: false };
	const lease = branchLease(binding);
	let result: unknown;
	switch (op) {
		case "messages":
			result = messagesPage(mode, action);
			break;
		case "paste":
			result = await pasteAction(mode, action, current);
			break;
		case "queue":
			result = await queueAction(mode, action, current);
			break;
		case "side":
			result = await sideAction(mode, action, current, () => sameRoot() && lease());
			if (isRecord(action) && action.kind === "branch" && isRecord(result) && result.ok === true) {
				const next = inspectInput().binding;
				if (!next || next.host !== binding.host || next.window !== binding.window || next.epoch === binding.epoch ||
					next.approval || next.root === root || next.root !== result.root) return { accepted: false };
				return { accepted: true, binding, result, next };
			}
			break;
	}
	return current() ? { accepted: true, binding, result } : { accepted: false };
}

/** 查询与投递复用同一宿主。所有写入在调用前后重新核验输入归属。 */
async function request(mode: InteractiveMode, msg: Record<string, unknown>): Promise<Record<string, unknown>> {
	if (msg.op === "binding") {
		if (msg.receipts !== undefined && !Array.isArray(msg.receipts)) {
			throw new RpcError("invalid_request", "无效的回执标识列表");
		}
		const input = inspectInput();
		const receipts = Array.isArray(msg.receipts) ? { receipts: readReceipts(msg.receipts) } : {};
		if (msg.desktop !== true || !input.binding || process.env.TERM_PROGRAM !== "omp-bot") {
			return { ...input, ...receipts };
		}
		return {
			...input,
			...receipts,
			queue: queueSnapshot(mode),
			side: sideSnapshot(mode),
			status: statusSnapshot(mode),
		};
	}
	if (msg.op === "receipts") {
		if (msg.ids !== undefined && !Array.isArray(msg.ids)) {
			throw new RpcError("invalid_request", "无效的回执标识列表");
		}
		return { receipts: readReceipts(msg.ids) };
	}
	if (process.env.TERM_PROGRAM === "omp-bot" &&
		(msg.op === "messages" || msg.op === "queue" || msg.op === "side" || msg.op === "paste")) {
		return desktop(mode, msg.op, msg.binding, msg.action).catch(() => ({ accepted: false }));
	}
	if (msg.op === "transfer") {
		try {
			return transfer(msg.binding, msg.next);
		} catch {
			throw new RpcError("denied", "输入授权无效");
		}
	}
	if (msg.op !== "list" && msg.op !== "send") throw new RpcError("invalid_request", "不支持的操作");
	const root = mode.sessionManager.getSessionId();
	const sessionFile = mode.sessionManager.getSessionFile();
	if (!sessionFile?.endsWith(".jsonl") || mode.collabGuest) {
		throw new RpcError("denied", "仅支持本地持久化会话");
	}
	const hub = createAgentHubRuntime({ sessionId: root, sessionFile, settings: mode.settings });
	const current = () => !mode.collabGuest && mode.sessionManager.getSessionId() === root;
	await hub.loadPersisted(current);
	if (!current()) throw new RpcError("denied", "根会话已切换");
	const agents = hub.registry.list().filter(ref => ref.kind === "sub" && hub.inSession?.(ref));
	if (msg.op === "send") {
		const target = typeof msg.agentId === "string" ? msg.agentId : typeof msg.id === "string" ? msg.id : undefined;
		if (!current() || !accepts(msg.binding) || !target || typeof msg.text !== "string" || !msg.text.trim()) {
			throw new RpcError("denied", "输入授权无效");
		}
		if (mode.approvalOwnsComposer || !agents.some(ref => ref.id === target) || !mode.isAddressable(target)) {
			throw new RpcError("denied", "当前无法向该代理发送消息");
		}
		await mode.sendToAgent(target, msg.text.trim());
		if (!current()) throw new RpcError("denied", "根会话已切换");
		return { root, accepted: target };
	}
	return { root, agents: agents.map(({ id, status }) => ({ id, status })) };
}

/** 读操作走无阻塞快路径，写操作按 FIFO 串行执行，避免慢写入阻塞查询。 */
export function attach(mode: InteractiveMode): void {
	const pipe = process.env.OMP_RPC_PIPE;
	delete process.env.OMP_RPC_PIPE;
	if (!pipe) throw Error("缺少本地 RPC 管道名");
	connectRoot(() => mode.collabGuest || mode.session.isSessionTransitioning
		? undefined : mode.sessionManager.getSessionId());
	const unsubscribe = mode.session.registerSessionChangeCallback(invalidate);
	const input = createConnection(pipe);
	input.once("close", () => {
		connectRoot(() => undefined);
		unsubscribe();
		mode.requestShutdown();
	});
	const writeResponse = (payload: Record<string, unknown>, id?: string | number): void => {
		if (input.destroyed || !input.writable) return;
		const body = id !== undefined ? { id, ...payload } : payload;
		input.write(JSON.stringify(body) + "\n");
	};
	let writeTail = Promise.resolve();
	const runRequest = async (msg: Record<string, unknown>, id: string | number | undefined): Promise<void> => {
		const payload = await request(mode, msg).catch(errorPayload);
		writeResponse(payload, id);
	};
	const lines = createInterface({ input });
	void (async () => {
		for await (const line of lines) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				writeResponse({ error: "请求格式无效", code: "invalid_request" });
				continue;
			}
			if (!isRecord(parsed)) {
				writeResponse({ error: "请求格式无效", code: "invalid_request" });
				continue;
			}
			const id = requestId(parsed);
			const op = typeof parsed.op === "string" ? parsed.op : undefined;
			if (op && WRITE_OPS.has(op)) {
				const task = () => runRequest(parsed, id);
				writeTail = writeTail.then(task, task);
			} else if (op && READ_ONLY_OPS.has(op)) {
				void runRequest(parsed, id);
			} else {
				writeResponse({ error: "不支持的操作", code: "invalid_request" }, id);
			}
		}
	})().catch(error => {
		process.stderr.write(`RPC 管道异常 ${String(error)}\n`);
		input.destroy();
	});
}
