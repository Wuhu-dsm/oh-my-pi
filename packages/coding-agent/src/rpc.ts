/** M0 实验宿主内的两项私有调用。此文件随实验副本置于 OMP 的 src 目录。 */
import { createReadStream, writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { createAgentHubRuntime } from "./modes/agent-hub-runtime";
import type { InteractiveMode } from "./modes/interactive-mode";

/** 查询原会话树，执行前重新核验归属，代理复活及消息投递交给原宿主。 */
async function request(mode: InteractiveMode, line: string) {
	const msg = JSON.parse(line);
	const root = mode.sessionManager.getSessionId();
	const sessionFile = mode.sessionManager.getSessionFile();
	if (!sessionFile?.endsWith(".jsonl") || mode.collabGuest) throw Error("仅支持本地持久化会话");
	const hub = createAgentHubRuntime({ sessionId: root, sessionFile, settings: mode.settings });
	const current = () => !mode.collabGuest && mode.sessionManager.getSessionId() === root;
	await hub.loadPersisted(current);
	if (!current()) throw Error("根会话已切换");
	const agents = hub.registry.list().filter(ref => ref.kind === "sub" && hub.inSession?.(ref));
	if (msg.op === "list") {
		return { root, agents: agents.map(({ id, status }) => ({ id, status })) };
	}
	if (msg.op !== "send" || msg.root !== root || typeof msg.text !== "string" || !msg.text.trim()) {
		throw Error("无效请求或根会话不匹配");
	}
	if (mode.approvalOwnsComposer || !agents.some(ref => ref.id === msg.id) || !mode.isAddressable(msg.id)) {
		throw Error("当前无法向该代理发送消息");
	}
	await mode.sendToAgent(msg.id, msg.text.trim());
	return { root, accepted: msg.id };
}

/** 由父进程继承的私有双向套接字，严格一问一答，回执只表示原入口已受理。 */
export function attach(mode: InteractiveMode): void {
	const fd = Number(process.env.M0_RPC_FD);
	delete process.env.M0_RPC_FD;
	const input = createReadStream("", { fd });
	const lines = createInterface({ input });
	void (async () => {
		for await (const line of lines) {
			const result = await request(mode, line).catch(error => ({ error: String(error) }));
			writeSync(fd, JSON.stringify(result) + "\n");
		}
	})().catch(() => input.destroy());
}
