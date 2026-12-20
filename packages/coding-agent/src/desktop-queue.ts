import { richTextToPlainCopy } from "./atoms";
import type { InteractiveMode } from "./modes/interactive-mode";
import { desktopQueueParts, editQueuedDocument, queueChipText } from "./session/queued-messages";

type Action =
	| { kind: "remove" | "toggle"; id: string }
	| { kind: "restore"; id: string }
	| { kind: "edit"; id: string; parts: string[] }
	| { kind: "retry"; target?: number }
	| { kind: "interrupt" | "deliver" | "dequeue" | "clear" | "refresh" };

const retrying = new WeakMap<InteractiveMode["session"], object>();

function parse(value: unknown): Action | undefined {
	if (!value || typeof value !== "object" || !("kind" in value)) return;
	const { kind } = value;
	switch (kind) {
		case "retry":
			if (!("target" in value) || value.target === null) return { kind };
			if (typeof value.target === "number" && Number.isSafeInteger(value.target)) return { kind, target: value.target };
			return;
		case "interrupt": case "deliver": case "dequeue": case "clear": case "refresh":
			return { kind };
		case "remove": case "toggle": case "restore": case "edit": {
			if (!("id" in value) || typeof value.id !== "string" || !/^[cq]-[\w-]{1,128}$/u.test(value.id)) return;
			if (kind === "restore") return { kind, id: value.id };
			if (kind !== "edit") return { kind, id: value.id };
			if (!("parts" in value) || !Array.isArray(value.parts)) return;
			const parts: string[] = [];
			let bytes = 0;
			for (const item of value.parts) {
				if (typeof item !== "string") return;
				bytes += item.length;
				if (bytes > 65536 || parts.length >= 1024) return;
				parts.push(item);
			}
			return { kind, id: value.id, parts };
		}
	}
}

export function queueSnapshot(mode: InteractiveMode) {
	const { session } = mode;
	const busyRetry = retrying.has(session) || session.isRetrying;
	const deferred = session.isCompacting || mode.yieldCompaction !== undefined;
	const items = session.desktopQueueEntries().map(({ id, queue, message }) => {
		const text = queueChipText(message);
		const images = "content" in message && typeof message.content !== "string"
			? message.content.filter(part => part.type === "image")
			: [];
		return {
			id,
			mode: queue === "steering" ? "steer" : "followUp",
			text,
			segments: message.role === "user" ? desktopQueueParts(message.richText ?? [text]) : undefined,
			images: images.length,
			preview: mode.desktopQueuePreview(images[0]),
		};
	});
	for (const item of mode.compactionQueuedMessages) {
		const id = mode.desktopCompactionId(item);
		if (!id) continue;
		const segments = desktopQueueParts(item.richText ?? [item.text]);
		items.push({
			id, mode: item.mode, text: item.text, segments, images: item.images?.length ?? 0,
			preview: mode.desktopQueuePreview(item.images?.[0]),
		});
	}
	return {
		root: session.sessionId,
		running: session.isStreaming || session.isCompacting || busyRetry,
		retrying: busyRetry,
		retryable: !busyRetry && session.desktopRetryable,
		retryTarget: session.requests.last?.id,
		paused: session.desktopQueuePaused,
		deliverable: !session.isCompacting && session.hasInterruptibleInput,
		restorable: items.length > 0 || mode.yieldCompaction !== undefined,
		submitted: session.desktopQueueSubmitted,
		items,
		undo: (deferred ? mode.desktopCompactionUndo?.id : undefined) ?? session.desktopQueueUndoId,
	};
}

export async function queueAction(mode: InteractiveMode, request: unknown, current: () => boolean) {
	const action = parse(request);
	const session = mode.session;
	const root = session.sessionId;
	const writable = () => current() && mode.session === session && session.sessionId === root &&
		!session.isSessionTransitioning && !mode.collabGuest && !mode.focusedAgentId && !mode.approvalOwnsComposer;
	if (!action || !writable()) return { ok: false };

	let ok = false;
	let editor: {
		text: string;
		cursor: number;
		decor: { from: number; to: number; atom: true; richAtom: { type: string; n?: number } }[];
	} | undefined;
	switch (action.kind) {
		case "refresh":
			ok = true;
			break;
		case "remove": case "toggle": case "edit": {
			const index = mode.compactionQueuedMessages.findIndex(item => mode.desktopCompactionId(item) === action.id);
			if (index < 0) {
				ok = session.desktopQueueChange(action.id, action);
				if (ok && action.kind === "remove") mode.desktopCompactionUndo = undefined;
				break;
			}
			const pending = mode.compactionQueuedMessages;
			const item = pending[index]!;
			if (action.kind === "remove") {
				mode.desktopCompactionUndo = { id: action.id, item, before: pending[index - 1], after: pending[index + 1] };
				pending.splice(index, 1);
			} else if (action.kind === "toggle") {
				item.mode = item.mode === "steer" ? "followUp" : "steer";
			} else if ("parts" in action) {
				const document = editQueuedDocument(item.richText ?? [item.text], action.parts);
				if (!document || (!document.length && !item.images?.length)) break;
				item.richText = document;
				item.text = richTextToPlainCopy(document);
			}
			ok = true;
			break;
		}
		case "restore": {
			const undo = mode.desktopCompactionUndo;
			if (undo?.id === action.id && (session.isCompacting || mode.yieldCompaction)) {
				const pending = mode.compactionQueuedMessages;
				const before = undo.before === undefined ? -1 : pending.indexOf(undo.before);
				const after = undo.after === undefined ? -1 : pending.indexOf(undo.after);
				pending.splice(after >= 0 ? after : before >= 0 ? before + 1 : 0, 0, undo.item);
				mode.desktopCompactionUndo = undefined;
				ok = true;
			} else {
				ok = session.desktopQueueRestore(action.id);
			}
			break;
		}
		case "dequeue":
			if (session.desktopQueueEntries().length || mode.compactionQueuedMessages.length || mode.yieldCompaction) {
				mode.handleDequeue();
				ok = true;
			}
			break;
		case "clear":
			ok = mode.desktopRestoreQueue();
			break;
		case "deliver":
			if (session.hasInterruptibleInput && !session.isCompacting && !session.isAborting) {
				void session.desktopInterrupt(writable, true);
				ok = true;
			}
			break;
		case "interrupt":
			if ((session.isStreaming || session.isCompacting || session.isRetrying || retrying.has(session)) && !session.isAborting) {
				void session.desktopInterrupt(writable, false);
				ok = true;
			}
			break;
		case "retry": {
			if (session.isRetrying || session.isAborting || retrying.has(session) ||
				action.target !== session.requests.last?.id) break;
			const ticket = {};
			retrying.set(session, ticket);
			try {
				const live = session.requests.live;
				ok = live ? live.restart() : await session.desktopRetry(writable);
			} finally {
				const release = () => {
					if (retrying.get(session) !== ticket) return;
					retrying.delete(session);
					if (mode.session === session && session.sessionId === root) session.refreshDesktopQueueProjection();
				};
				if (ok) void session.waitForIdle().then(release, release);
				else release();
			}
			break;
		}
	}
	if (!writable()) return { ok: false };
	if (ok) {
		if (action.kind === "dequeue" || action.kind === "clear") {
			const props = mode.composer.field.props();
			const decor = "decor" in props ? props.decor?.flatMap(({ from, to, atom, richAtom }) =>
				atom && richAtom ? [{
					from, to, atom: true as const,
					richAtom: { type: richAtom.type, n: "n" in richAtom ? richAtom.n : undefined },
				}] : [],
			) ?? [] : [];
			editor = { text: mode.composer.text(), cursor: mode.composer.cursor(), decor };
		}
		mode.updatePendingMessagesDisplay();
	}
	return { ok, snapshot: queueSnapshot(mode), editor };
}
