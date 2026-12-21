/**
 * Headless `/btw` turn lifecycle shared by the TUI controller and RPC mode:
 * record bookkeeping for a new topic or follow-up, and the ephemeral model turn.
 */
import type { AssistantMessage, ImageContent, Message, Model } from "@oh-my-pi/pi-ai";
import { prompt, Snowflake } from "@oh-my-pi/pi-utils";
import btwUserPrompt from "../prompts/system/btw-user.md" with { type: "text" };
import btwSteerPrompt from "../prompts/steering/btw-steer.md" with { type: "text" };
import type { AgentSession } from "./agent-session";
import type { EphemeralTurnResult } from "./agent-session-types";
import { type BtwHistoryRecord, type BtwHistoryTurn, getBtwLatestTurn, getBtwTurns } from "./btw-history";

export interface BtwTurnStart {
	/** The record with the new turn appended, status `running`. */
	record: BtwHistoryRecord;
	/** Earlier turns of a follow-up's topic, replayed as context. */
	history?: readonly BtwHistoryTurn[];
	/** Provider lineage key; successful follow-ups share one, a failed turn starts a fresh one. */
	conversationKey: string;
}

/** What a `/btw` turn may look at on its own: read-only tools, as many rounds as it needs (Esc cancels). */
const BTW_READ_TOOLS = { names: ["read", "grep", "glob"] } as const;

/** The message that steers the main session with a topic's conversation (`formatBtwConversation`'s text). */
export function renderBtwSteerPrompt(conversation: string): string {
	return prompt.render(btwSteerPrompt, { conversation });
}

/** Start a new topic headed by `title` when given, or append a follow-up turn to `previous`. */
export function beginBtwTurn(
	question: string,
	leafId: string | null,
	previous?: BtwHistoryRecord,
	images?: ImageContent[],
	title?: string,
	retry = false,
): BtwTurnStart {
	const now = Date.now();
	const turn: BtwHistoryTurn = {
		question,
		...(images?.length ? { images } : {}),
		answer: "",
		status: "running",
		createdAt: now,
		updatedAt: now,
	};
	const record: BtwHistoryRecord = previous
		? retry
			? patchLatestBtwTurn(previous, { ...turn, createdAt: getBtwLatestTurn(previous).createdAt, error: undefined })
			: { ...previous, followUps: [...(previous.followUps ?? []), turn] }
		: { ...turn, id: Snowflake.next(), leafId, ...(title ? { title } : {}) };
	const earlier = previous ? getBtwTurns(previous) : undefined;
	const history = retry ? earlier?.slice(0, -1) : earlier;
	// A cancelled/failed transport may still be unwinding. Start a fresh
	// lineage after that boundary, while successful follow-ups share one.
	const transportEpoch = (history?.findLastIndex(item => item.status !== "complete") ?? -1) + 1;
	return { record, history, conversationKey: `btw:${record.id}:${retry ? Snowflake.next() : transportEpoch}` };
}

/** Patch the record's latest turn (the last follow-up, else the record itself). */
export function patchLatestBtwTurn(record: BtwHistoryRecord, patch: Partial<BtwHistoryTurn>): BtwHistoryRecord {
	const apply = <T extends BtwHistoryTurn>(turn: T) => {
		const next = { ...turn, ...patch };
		// The store accepts an absent error, not a present undefined after retry.
		if (next.error === undefined) delete next.error;
		return next;
	};
	const followUps = record.followUps;
	if (!followUps?.length) return apply(record);
	return { ...record, followUps: [...followUps.slice(0, -1), apply(followUps[followUps.length - 1]!)] };
}

/** How a `/btw` turn's prompt flags render: the same for a question asked now and one replayed. */
interface BtwPromptFlags {
	/** Ask for steering prompts in an `<inject>` block (the `btw.inject` setting). */
	inject?: boolean;
	/**
	 * The topic answers messages sent while the main agent works (`steeringTarget: aside`): each answer first
	 * decides whether the message must reach the agent, in an `<inject>` block that steers it once closed.
	 */
	working?: boolean;
}

/** A `/btw` question as the side turn's prompt message: what a later turn replays ahead of its answer. */
export function btwPromptMessage(
	question: string,
	images: readonly ImageContent[] | undefined,
	flags: BtwPromptFlags,
	timestamp: number,
): Message {
	return {
		role: "user",
		content: [
			{
				type: "text",
				text: prompt.render(btwUserPrompt, { question, inject: flags.inject, working: flags.working }),
			},
			...(images ?? []),
		],
		attribution: "agent",
		timestamp,
	};
}

export interface BtwBranchTurn {
	question: string;
	images?: readonly ImageContent[];
	answer?: AssistantMessage;
	createdAt: number;
}

export interface DesktopBtwBranch {
	current: () => boolean;
	turns: readonly BtwBranchTurn[];
}

export function btwHistoryAssistant(turn: BtwHistoryTurn, model: Model): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: turn.answer }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: turn.updatedAt,
	};
}

function promptQuestion(turn: Pick<BtwHistoryTurn, "question" | "fileContext">): string {
	return turn.fileContext ? `${turn.question}\n\n${turn.fileContext}` : turn.question;
}

/**
 * Run one `/btw` question as an ephemeral turn; earlier turns of its topic are replayed as context.
 * Not `async`: returns the session's own promise so callers settle on the same tick as the turn.
 */
export function runBtwTurn(
	session: Pick<AgentSession, "model" | "runEphemeralTurn">,
	args: BtwPromptFlags & {
		question: string;
		/** Optional explicit model snapshot for this side turn; never mutates `session.model`. */
		model?: Model;
		/** When `false`, disables read-only tools for this side turn (default: `true`). */
		allowReadTools?: boolean;
		fileContext?: string;
		/** Images attached to this question; earlier turns replay their own. */
		images?: ImageContent[];
		history?: readonly BtwHistoryTurn[];
		/**
		 * Earlier turns as they ran (prompt, tool rounds, reply; see `btwPromptMessage` and
		 * `EphemeralTurnResult.messages`): replayed instead of `history`'s saved text when given.
		 */
		replay?: readonly Message[];
		conversationKey: string;
		onTextDelta: (delta: string) => void;
		signal: AbortSignal;
	},
): Promise<EphemeralTurnResult> {
	const model = args.model ?? session.model;
	if (!model) throw new Error("No active model available for /btw.");
	const history: Message[] = args.replay ? [...args.replay] : [];
	if (!args.replay) {
		for (const turn of args.history ?? []) {
			history.push(btwPromptMessage(promptQuestion(turn), turn.images, args, turn.createdAt));
			if (!turn.answer) continue;
			// Saved BTW history contains visible text, not provider-native reasoning
			// or replay signatures. These are context messages, not new billed turns.
			history.push(btwHistoryAssistant(turn, model));
		}
	}
	return session.runEphemeralTurn({
		...(args.model ? { model: args.model } : {}),
		promptText: prompt.render(btwUserPrompt, {
			question: promptQuestion(args),
			inject: args.inject,
			working: args.working,
		}),
		promptImages: args.images,
		history,
		conversationKey: args.conversationKey,
		// /btw answers are read in full and saved to history: keep the
		// repeated-line collapse, but not the 4 KiB cap meant for one-liners.
		replyMaxBytes: Number.POSITIVE_INFINITY,
		readTools: args.allowReadTools === false ? undefined : BTW_READ_TOOLS,
		purpose: "btw",
		onTextDelta: args.onTextDelta,
		signal: args.signal,
	});
}
