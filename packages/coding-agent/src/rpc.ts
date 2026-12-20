/** Windows 实验沿用 M0 的启动标识，值为父进程创建的本地管道名。 */
import { accepts, branchLease, connectRoot, inspectInput, invalidate, transfer } from "@oh-my-pi/pi-tui/driver/ownership";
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

async function desktop(mode: InteractiveMode, op: "messages" | "queue" | "side" | "paste", binding: unknown, action: unknown) {
	const root = mode.sessionManager.getSessionId();
	const sameRoot = () => !mode.collabGuest && !mode.approvalOwnsComposer && mode.sessionManager.getSessionId() === root;
	const current = () => sameRoot() && accepts(binding);
	if (!isRecord(binding) || binding.approval !== "" || binding.window !== "main" || !current()) return { accepted: false };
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

/** 沿用 M0 代理查询和投递。真正调用前重新核验输入归属。 */
async function request(mode: InteractiveMode, line: string) {
	const msg = JSON.parse(line);
	if (msg.op === "binding") {
		const input = inspectInput();
		if (msg.desktop !== true || !input.binding || input.binding.window !== "main" || process.env.TERM_PROGRAM !== "omp-bot") return input;
		return { ...input, queue: queueSnapshot(mode), side: sideSnapshot(mode), status: statusSnapshot(mode) };
	}
	if (process.env.TERM_PROGRAM === "omp-bot" &&
		(msg.op === "messages" || msg.op === "queue" || msg.op === "side" || msg.op === "paste")) {
		return desktop(mode, msg.op, msg.binding, msg.action).catch(() => ({ accepted: false }));
	}
	if (msg.op === "transfer") return transfer(msg.binding, msg.next);
	if (msg.op !== "list" && msg.op !== "send") throw Error("不支持的操作");
	const root = mode.sessionManager.getSessionId();
	const sessionFile = mode.sessionManager.getSessionFile();
	if (!sessionFile?.endsWith(".jsonl") || mode.collabGuest) throw Error("仅支持本地持久化会话");
	const hub = createAgentHubRuntime({ sessionId: root, sessionFile, settings: mode.settings });
	const current = () => !mode.collabGuest && mode.sessionManager.getSessionId() === root;
	await hub.loadPersisted(current);
	if (!current()) throw Error("根会话已切换");
	const agents = hub.registry.list().filter(ref => ref.kind === "sub" && hub.inSession?.(ref));
	if (msg.op === "send") {
		if (!accepts(msg.binding) || typeof msg.text !== "string" || !msg.text.trim()) throw Error("输入授权无效");
		if (mode.approvalOwnsComposer || !agents.some(ref => ref.id === msg.id) || !mode.isAddressable(msg.id)) {
			throw Error("当前无法向该代理发送消息");
		}
		await mode.sendToAgent(msg.id, msg.text.trim());
		return { root, accepted: msg.id };
	}
	return { root, agents: agents.map(({ id, status }) => ({ id, status })) };
}

/** 实验限单个空闲宿主，管道关闭时由 OMP 等待已接收的输入完成后退出。 */
export function attach(mode: InteractiveMode): void {
	const pipe = process.env.M0_RPC_FD;
	delete process.env.M0_RPC_FD;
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
	const lines = createInterface({ input });
	void (async () => {
		for await (const line of lines) {
			const result = await request(mode, line).catch(() => ({ error: "宿主拒绝了请求" }));
			input.write(JSON.stringify(result) + "\n");
		}
	})().catch(error => {
		process.stderr.write(`RPC 管道异常 ${String(error)}\n`);
		input.destroy();
	});
}
