/** Windows 实验沿用 M0 的启动标识，值为父进程创建的本地管道名。 */
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { createAgentHubRuntime } from "./modes/agent-hub-runtime";
import type { InteractiveMode } from "./modes/interactive-mode";

/** 只开放当前根会话的代理查询，加载持久记录后再次确认归属。 */
async function request(mode: InteractiveMode, line: string) {
	if (JSON.parse(line)?.op !== "list") throw Error("仅支持代理查询");
	const root = mode.sessionManager.getSessionId();
	const sessionFile = mode.sessionManager.getSessionFile();
	if (!sessionFile?.endsWith(".jsonl") || mode.collabGuest) throw Error("仅支持本地持久化会话");
	const hub = createAgentHubRuntime({ sessionId: root, sessionFile, settings: mode.settings });
	const current = () => !mode.collabGuest && mode.sessionManager.getSessionId() === root;
	await hub.loadPersisted(current);
	if (!current()) throw Error("根会话已切换");
	const agents = hub.registry.list().filter(ref => ref.kind === "sub" && hub.inSession?.(ref));
	return { root, agents: agents.map(({ id, status }) => ({ id, status })) };
}

/** 实验限单个空闲宿主，管道关闭时由 OMP 等待已接收的输入完成后退出。 */
export function attach(mode: InteractiveMode): void {
	const pipe = process.env.M0_RPC_FD;
	delete process.env.M0_RPC_FD;
	if (!pipe) throw Error("缺少本地 RPC 管道名");
	const input = createConnection(pipe);
	input.once("close", () => mode.requestShutdown());
	const lines = createInterface({ input });
	void (async () => {
		for await (const line of lines) {
			const result = await request(mode, line).catch(error => ({ error: String(error) }));
			input.write(JSON.stringify(result) + "\n");
		}
	})().catch(error => {
		process.stderr.write(`RPC 管道异常 ${String(error)}\n`);
		input.destroy();
	});
}
