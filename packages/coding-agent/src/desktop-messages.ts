import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import { obfuscateRichText, richTextToPlainCopy } from "./atoms";
import type { InteractiveMode } from "./modes/interactive-mode";
import { pageRpcMessages, RpcMessagesPageError } from "./modes/rpc/rpc-messages";
import { textContent } from "./session/transcript/transcript-entry";
import { providerDisplayText } from "./ui/transcript/provider-text";

interface Branch {
	sessionId: string;
	leafId: string | null;
	messages: AgentMessage[];
	ids: Map<AgentMessage, string>;
}

// 会话内存可能已压缩。分页器读取同一活动分支，条目身份不随 TSP 重挂改变。
const branches = new WeakMap<InteractiveMode, Branch>();

export function messagesPage(mode: InteractiveMode, action: unknown) {
	if (mode.session.isStreaming || mode.session.isCompacting) return { code: "session_busy" };
	if (!isRecord(action) || typeof action.limit !== "number" || !Number.isSafeInteger(action.limit) ||
		action.limit < 1 || action.limit > 256 || (action.cursor != null && typeof action.cursor !== "string")) {
		return { code: "unavailable" };
	}
	const sessionId = mode.sessionManager.getSessionId();
	const leafId = mode.sessionManager.getLeafId();
	let branch = branches.get(mode);
	if (!branch || branch.sessionId !== sessionId || branch.leafId !== leafId || action.cursor == null) {
		branch = { sessionId, leafId, messages: [], ids: new Map() };
		for (const entry of mode.sessionManager.getBranch()) {
			if (entry.type !== "message" || (entry.message.role !== "user" && entry.message.role !== "assistant")) continue;
			branch.messages.push(entry.message);
			branch.ids.set(entry.message, entry.id);
		}
		branches.set(mode, branch);
	}
	const { messages, ids } = branch;
	try {
		const page = pageRpcMessages(messages, { sessionId, leafId, messageCount: messages.length }, {
			cursor: action.cursor ?? undefined, limit: action.limit,
		});
		const rows: { id: string; role: "user" | "assistant"; text: string }[] = [];
		const obfuscator = mode.session.obfuscator;
		for (const message of page.messages) {
			const id = ids.get(message)!;
			if (message.role === "user") {
				const text = richTextToPlainCopy(obfuscateRichText(message.richText ?? textContent(message.content), obfuscator));
				if (text) rows.push({ id: `${id}:0`, role: "user", text });
			} else if (message.role === "assistant") {
				for (const [index, part] of message.content.entries()) {
					if (part.type !== "text" || !part.text.trim()) continue;
					rows.push({ id: `${id}:${index}`, role: "assistant", text: providerDisplayText(part.text.trim(), obfuscator) });
				}
			}
		}
		if (!page.nextCursor) branches.delete(mode);
		return { rows, nextCursor: page.nextCursor, totalMessages: page.totalMessages };
	} catch (error) {
		branches.delete(mode);
		if (error instanceof RpcMessagesPageError) return { code: error.code };
		throw error;
	}
}
