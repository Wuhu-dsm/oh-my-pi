import { randomUUID } from "node:crypto";
import type { RichTextAtom, RichTextPart } from "@oh-my-pi/pi-wire";
import type { InteractiveMode } from "./modes/interactive-mode";
import type { DetectedSecretSpan } from "./secrets/detect";
import { PASTE_MAX_CHARS } from "./ui/composer/attachments";
import type { SecretPasteAnswer, SecretPasteQuestion } from "./ui/overlays/panels/secret-paste-prompt";

const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const TOKEN_PREFIX = "omp-paste:";
const ESCAPED_PREFIX = "omp-paste::";
const TOKEN_BODY = "omp-paste:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const TOKEN = new RegExp(TOKEN_BODY, "g");
const TOKEN_STICKY = new RegExp(TOKEN_BODY, "y");
const ESCAPED_TOKEN_PREFIX = /omp-paste::/g;

type Mode = "capsule" | "local" | "wrap";
type Secret = Extract<RichTextAtom, { type: "secret" }>;
type Piece = string | Secret;
type Selection = Readonly<{ editor: string; surface: string; anchor: number; focus: number }>;
type Action =
	| (Selection & { kind: "start"; text: string; raw: boolean })
	| { kind: "answer"; question: string; name: string | null }
	| { kind: "view" | "expand"; token: string }
	| { kind: "update"; token: string; text: string; mode: Mode };

type Stored =
	| { kind: "secret"; secret: Secret }
	| { kind: "capsule" | "wrap"; pieces: readonly Piece[] }
	| { kind: "local"; text: string; uri: string };

type Chip = {
	token: string;
	label: string;
	mode: Mode | "secret";
	lines: number;
	bytes: number;
};
type Question = { kind: "question"; id: string; preview: SecretPasteQuestion["secret"]; error?: string };
type Result =
	| { kind: "insert"; parts: readonly (string | Chip)[]; private: boolean }
	| { kind: "view"; chip: Chip; text: string; editable: boolean }
	| { kind: "updated"; chip: Chip }
	| Question
	| { kind: "error" };

type Ask = (question: SecretPasteQuestion) => Promise<SecretPasteAnswer | undefined>;
type Scope = Readonly<{
	root: string;
	current: () => boolean;
	protect: (text: string, spans: readonly DetectedSecretSpan[], ask: Ask, current: () => boolean) => Promise<readonly Piece[]>;
	detect: (text: string) => readonly DetectedSecretSpan[];
	save: (text: string, current: () => boolean) => Promise<string | undefined>;
}>;

type Owned = { root: string; item: Stored };
type Pending = {
	root: string;
	current: () => boolean;
	cancelled: boolean;
	next: (result: Result) => void;
	question?: { view: Question; ask: SecretPasteQuestion; settle: (answer?: SecretPasteAnswer) => void };
};

const ERROR: Result = { kind: "error" };

function clipboardText(value: unknown): string | undefined {
	if (typeof value !== "string" || Buffer.byteLength(value) > MAX_TEXT_BYTES) return undefined;
	return value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

function parse(value: unknown): Action | undefined {
	if (typeof value !== "object" || value === null || !("kind" in value)) return;
	switch (value.kind) {
		case "start": {
			if (!("editor" in value && "surface" in value && "anchor" in value && "focus" in value && "text" in value && "raw" in value)) return;
			const { editor, surface, anchor, focus, raw } = value;
			const text = clipboardText(value.text);
			if (typeof editor !== "string" || !editor || typeof surface !== "string" || !surface ||
				typeof anchor !== "number" || !Number.isSafeInteger(anchor) || anchor < 0 ||
				typeof focus !== "number" || !Number.isSafeInteger(focus) || focus < 0 ||
				typeof raw !== "boolean" || !text) return;
			return { kind: "start", editor, surface, anchor, focus, raw, text };
		}
		case "answer":
			if (!("question" in value && "name" in value) || typeof value.question !== "string" ||
				(value.name !== null && (typeof value.name !== "string" || value.name.length > 64))) return;
			return { kind: "answer", question: value.question, name: value.name };
		case "view":
		case "expand":
			if ("token" in value && typeof value.token === "string") return { kind: value.kind, token: value.token };
			return;
		case "update": {
			if (!("token" in value && "mode" in value && "text" in value) || typeof value.token !== "string" ||
				(value.mode !== "capsule" && value.mode !== "wrap" && value.mode !== "local")) return;
			const text = clipboardText(value.text);
			if (text !== undefined) return { kind: "update", token: value.token, text, mode: value.mode };
		}
	}
}

function lines(text: string): number {
	if (!text) return 0;
	let count = 1;
	for (let at = text.indexOf("\n"); at !== -1 && at + 1 < text.length; at = text.indexOf("\n", at + 1)) count++;
	return count;
}

function pieces(item: Exclude<Stored, { kind: "secret" }>): readonly Piece[] {
	return item.kind === "local" ? [item.text] : item.pieces;
}

function previewText(item: Exclude<Stored, { kind: "secret" }>): string {
	if (item.kind === "local") return item.text;
	if (item.pieces.length === 1 && typeof item.pieces[0] === "string") return item.pieces[0];
	return item.pieces.map(part => typeof part === "string" ? part :
		part.id && !part.ephemeral ? `@s:${part.id}` : "••••••••").join("");
}

function describe(token: string, item: Stored): Chip {
	if (item.kind === "secret") {
		return {
			token,
			label: item.secret.ephemeral ? `临时密钥 #${item.secret.n ?? 1}` : `@s:${item.secret.id}`,
			mode: "secret",
			lines: 0,
			bytes: 0,
		};
	}
	const text = previewText(item);
	return { token, label: item.kind === "local" ? item.uri : "粘贴文本", mode: item.kind, lines: lines(text), bytes: Buffer.byteLength(text) };
}

/** One root's paste references, including those still reachable through editor undo. */
export class DesktopPaste {
	#stored = new Map<string, Owned>();
	#pending: Pending | undefined;

	#put(root: string, item: Stored): Chip {
		const token = TOKEN_PREFIX + randomUUID();
		this.#stored.set(token, { root, item });
		return describe(token, item);
	}

	#inline(root: string, content: readonly Piece[], privateText: boolean): Result {
		return { kind: "insert", private: privateText, parts: content.map(piece => typeof piece === "string" ? piece : this.#put(root, { kind: "secret", secret: piece })) };
	}

	#cancel(): void {
		if (!this.#pending) return;
		const pending = this.#pending;
		this.#pending = undefined;
		pending.cancelled = true;
		pending.question?.settle(undefined);
		pending.next(ERROR);
	}

	async #prepare(action: Extract<Action, { kind: "start" }>, scope: Scope, pending: Pending): Promise<Result> {
		const current = () => !pending.cancelled && pending.current();
		const { text, raw } = action;
		if (!current()) return ERROR;
		const spans = scope.detect(text);
		const suspect = spans.length > 0;
		if (raw) return this.#inline(scope.root, [text], suspect);
		let pastedPlain = false;
		const content = !suspect ? [text] : await scope.protect(text, spans, ask => {
			if (!current()) return Promise.resolve(undefined);
			const { promise, resolve } = Promise.withResolvers<SecretPasteAnswer | undefined>();
			const view: Question = { kind: "question", id: randomUUID(), preview: ask.secret };
			pending.question = { view, ask, settle: answer => {
				if (answer?.kind === "plain") pastedPlain = true;
				resolve(answer);
			} };
			pending.next(view);
			return promise;
		}, current);
		if (!current()) return ERROR;
		const count = lines(text);
		if (pastedPlain || (count < 100 && text.length <= PASTE_MAX_CHARS)) return this.#inline(scope.root, content, pastedPlain || (suspect && !content.some(part => typeof part !== "string")));
		if (count >= 1000 && !suspect && content.length === 1 && typeof content[0] === "string") {
			const uri = await scope.save(text, current).catch(() => undefined);
			if (!current()) return ERROR;
			if (uri) return { kind: "insert", private: false, parts: [this.#put(scope.root, { kind: "local", text, uri })] };
		}
		return { kind: "insert", private: false, parts: [this.#put(scope.root, { kind: "capsule", pieces: content })] };
	}

	action(value: unknown, scope: Scope): Promise<Result> | Result {
		const action = parse(value);
		if (!action || !scope.current()) return ERROR;
		if (this.#pending && (this.#pending.root !== scope.root || !this.#pending.current())) this.#cancel();
		switch (action.kind) {
			case "start": {
				this.#cancel();
				const { promise, resolve } = Promise.withResolvers<Result>();
				const pending: Pending = { root: scope.root, current: scope.current, cancelled: false, next: resolve };
				this.#pending = pending;
				const finish = (result: Result) => {
					if (this.#pending !== pending) return;
					this.#pending = undefined;
					pending.next(result);
				};
				void this.#prepare(action, scope, pending).then(finish, () => finish(ERROR));
				return promise;
			}
			case "answer": {
				const pending = this.#pending;
				const answer = pending?.question;
				if (!pending || !answer || answer.view.id !== action.question || pending.root !== scope.root) return ERROR;
				const name = action.name?.trim();
				const error = name ? answer.ask.validate(name) : undefined;
				if (error) return { ...answer.view, error };
				const { promise, resolve } = Promise.withResolvers<Result>();
				pending.next = resolve;
				pending.question = undefined;
				answer.settle(action.name === null ? { kind: "plain" } : name ? { kind: "protect", name } : { kind: "protect" });
				return promise;
			}
			default:
				return this.#attachment(action, scope);
		}
	}

	async #attachment(action: Extract<Action, { token: string }>, scope: Scope): Promise<Result> {
		const owned = this.#stored.get(action.token);
		if (!owned || owned.root !== scope.root || owned.item.kind === "secret") return ERROR;
		const item = owned.item;
		const body = pieces(item);
		if (action.kind === "view") {
			return { kind: "view", chip: describe(action.token, item), text: previewText(item), editable: body.every(piece => typeof piece === "string") };
		}
		if (action.kind === "expand") return this.#inline(scope.root, body, body.some(piece => typeof piece === "string" && scope.detect(piece).length > 0));
		if (action.kind !== "update" || !body.every(piece => typeof piece === "string") || scope.detect(action.text).length > 0) return ERROR;
		let replacement: Stored;
		if (action.mode === "local") {
			const uri = await scope.save(action.text, scope.current).catch(() => undefined);
			if (!uri || !scope.current() || this.#stored.get(action.token) !== owned) return ERROR;
			replacement = { kind: "local", text: action.text, uri };
		} else {
			replacement = { kind: action.mode, pieces: [action.text] };
		}
		if (!scope.current()) return ERROR;
		this.#stored.set(action.token, { root: scope.root, item: replacement });
		return { kind: "updated", chip: describe(action.token, replacement) };
	}

	/** Mounted onSend resolves exact owned tokens; stale tokens never become request text. */
	resolve(text: string, root: string): readonly RichTextPart[] | false | undefined {
		if (!text.includes(TOKEN_PREFIX)) return;
		const parts: RichTextPart[] = [];
		let found = false;
		let end = 0;
		let capsule = 0;
		for (const match of text.matchAll(TOKEN)) {
			const token = match[0];
			const owned = this.#stored.get(token);
			if (!owned || owned.root !== root) return false;
			const item = owned.item;
			found = true;
			if (match.index > end) parts.push(text.slice(end, match.index).replace(ESCAPED_TOKEN_PREFIX, TOKEN_PREFIX));
			if (item.kind === "secret") parts.push(item.secret);
			else if (item.kind === "local") {
				const before = match.index > 0 && !/\s/.test(text[match.index - 1]) ? " " : "";
				const after = match.index + token.length < text.length && !/\s/.test(text[match.index + token.length]) ? " " : "";
				parts.push(before + item.uri + after);
			} else {
				parts.push({ type: "paste", n: ++capsule, content: item.pieces, ...(item.kind === "wrap" ? { wrapped: true } : {}) });
			}
			end = match.index + token.length;
		}
		if (!found && !text.includes("omp-paste::")) return;
		if (end < text.length) parts.push(text.slice(end).replace(ESCAPED_TOKEN_PREFIX, TOKEN_PREFIX));
		return parts;
	}
}

export function hasOnlyValidPasteTokens(text: string): boolean {
	let at = 0;
	while ((at = text.indexOf(TOKEN_PREFIX, at)) !== -1) {
		if (text.startsWith(ESCAPED_PREFIX, at)) {
			at += ESCAPED_PREFIX.length;
			continue;
		}
		TOKEN_STICKY.lastIndex = at;
		if (!TOKEN_STICKY.exec(text)) return false;
		at = TOKEN_STICKY.lastIndex;
	}
	return true;
}

export function pasteAction(mode: InteractiveMode, action: unknown, current: () => boolean) {
	return mode.desktopPasteAction(action, current);
}
