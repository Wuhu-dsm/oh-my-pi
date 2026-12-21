import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { type BtwHistoryRecord, type BtwHistoryTurn, getBtwLatestTurn } from "./btw-history-model";
import { acquireFileLock, type FileLockHandle, isEnoent, logger, toError } from "@oh-my-pi/pi-utils";
import { writeFileAtomically } from "../utils/atomic-file";
import { BTW_HISTORY_DIR } from "./artifacts-dir-entries";

export {
	type BtwHistoryRecord,
	type BtwHistoryTurn,
	formatBtwConversation,
	getBtwCopyText,
	getBtwInject,
	getBtwLatestTurn,
	getBtwRecordInject,
	getBtwTurns,
	getBtwTurnKey,
} from "./btw-history-model";

export interface BtwSidePreferences {
	/** Optional side-chat model selector; absent means follow the main session model. */
	readonly model?: { readonly provider: string; readonly id: string };
	/** When `false`, side turns run without read-only tools; absent or `true` permits read/grep/glob. */
	readonly allowReadTools?: boolean;
}

const modelSelectorSchema = type({ provider: "string > 0", id: "string > 0", "+": "reject" });
const preferencesSchema = type({
	"model?": modelSelectorSchema,
	"allowReadTools?": "boolean",
	"+": "reject",
});
/** Non-`.json` sidecar name so older hosts ignore it when scanning `entry-*.json` records. */
const PREFERENCES_FILE = "settings.prefs";

function parsePreferences(value: unknown): BtwSidePreferences {
	const result = preferencesSchema(value);
	if (result instanceof type.errors) {
		throw new Error(`Invalid BTW preferences: ${result.summary}`);
	}
	return Object.freeze({
		...(result.model ? { model: Object.freeze({ provider: result.model.provider, id: result.model.id }) } : {}),
		...(result.allowReadTools !== undefined ? { allowReadTools: result.allowReadTools } : {}),
	});
}

async function readPreferences(filePath: string): Promise<BtwSidePreferences> {
	try {
		const stat = await fs.lstat(filePath);
		if (!stat.isFile()) return Object.freeze({});
		const raw = await fs.readFile(filePath, "utf8");
		return parsePreferences(JSON.parse(raw));
	} catch (error) {
		if (!isEnoent(error)) {
			logger.warn("Ignoring unreadable BTW preferences", { path: filePath, error: toError(error).message });
		}
		return Object.freeze({});
	}
}

const imageSchema = type({ type: "'image'", data: "string", mimeType: "string" });
const turnFields = {
	question: "string",
	"images?": imageSchema.array(),
	"fileContext?": "string",
	answer: "string",
	status: "'running' | 'complete' | 'cancelled' | 'error' | 'interrupted'",
	createdAt: "0 <= number <= 8640000000000000",
	updatedAt: "0 <= number <= 8640000000000000",
	"error?": "string",
} as const;
const turnSchema = type({ ...turnFields, "+": "reject" });
const recordSchema = type({
	...turnFields,
	id: "string > 0",
	leafId: "string | null",
	// `title` lives in the `entry-<id>.title` sidecar: older builds reject unknown record keys.
	"followUps?": turnSchema.array(),
	"+": "reject",
});

function parseRecord(value: unknown): BtwHistoryRecord {
	const result = recordSchema(value);
	if (result instanceof type.errors) {
		throw new Error(`Invalid BTW history record: ${result.summary}`);
	}
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(result.id)) {
		throw new Error("Invalid BTW history record id");
	}
	return result;
}

function snapshotRecord(record: BtwHistoryRecord, recover = false): BtwHistoryRecord {
	const snapshotTurn = (turn: BtwHistoryTurn): BtwHistoryTurn =>
		Object.freeze({ ...turn, status: recover && turn.status === "running" ? "interrupted" : turn.status });
	return Object.freeze({
		...record,
		status: recover && record.status === "running" ? "interrupted" : record.status,
		...(record.followUps ? { followUps: Object.freeze(record.followUps.map(snapshotTurn)) } : {}),
	});
}

function recordFileName(id: string): string {
	// The prefix also prevents Windows device names (CON, NUL, etc.).
	return `entry-${id}.json`;
}

/** Older builds only read `.json` names, so the title sidecar never breaks their history. */
function titleFileName(id: string): string {
	return `entry-${id}.title`;
}

interface StoredRecord {
	record: BtwHistoryRecord;
	revision: string;
}

async function readRecord(filePath: string): Promise<StoredRecord | undefined> {
	try {
		const stat = await fs.lstat(filePath);
		if (!stat.isFile()) throw new Error("Expected a regular file");
		const bytes = await fs.readFile(filePath);
		const record = parseRecord(JSON.parse(bytes.toString("utf8")));
		if (path.basename(filePath) !== recordFileName(record.id)) {
			throw new Error("Record id does not match its filename");
		}
		return { record, revision: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw new Error(`Failed to read BTW history ${filePath}: ${toError(error).message}`, { cause: error });
	}
}

/** A missing or unreadable title only loses the heading; the topic still opens under its question. */
async function readTitle(filePath: string): Promise<string | undefined> {
	try {
		const stat = await fs.lstat(filePath);
		if (!stat.isFile()) throw new Error("Expected a regular file");
		return await fs.readFile(filePath, "utf8");
	} catch (error) {
		if (!isEnoent(error)) {
			logger.warn("Ignoring unreadable BTW history title", { path: filePath, error: toError(error).message });
		}
		return undefined;
	}
}

function historyDirectory(artifactsDir: string, scope: string | undefined): string {
	const root = path.join(artifactsDir, BTW_HISTORY_DIR);
	if (scope === undefined) return root;
	// Session ids come from session headers; never let one escape the history root.
	const segment = /^[\w-]+$/.test(scope) ? scope : new Bun.CryptoHasher("sha256").update(scope).digest("hex");
	return path.join(root, "sessions", segment);
}

/** The topic on disk is missing or was rewritten since this store read it; retrying the same write can never succeed. */
export class BtwHistoryConflictError extends Error {
	constructor(readonly recordId: string) {
		super(`BTW history conflict for ${recordId}; reopen history before retrying`);
		this.name = "BtwHistoryConflictError";
	}
}

/** Session-local sidecar storage; never reads or writes the main session journal. */
export class BtwHistoryStore {
	readonly #directory: string | undefined;
	readonly #records = new Map<string, BtwHistoryRecord>();
	readonly #revisions = new Map<string, string>();
	readonly #leases = new Map<string, FileLockHandle>();
	#preferences: BtwSidePreferences = Object.freeze({});
	#snapshot: readonly BtwHistoryRecord[] = Object.freeze([]);
	#pending: Promise<void> = Promise.resolve();
	#writeError: Error | undefined;

	constructor(directory: string | undefined) {
		this.#directory = directory;
	}

	/**
	 * Open the BTW history for an artifacts directory. Subagents share their
	 * parent's artifacts directory, so a `scope` (the owning session id) keeps
	 * each focused agent's side conversations apart from main and its siblings.
	 */
	static async open(artifactsDir: string | undefined, scope?: string): Promise<BtwHistoryStore> {
		const store = new BtwHistoryStore(artifactsDir === undefined ? undefined : historyDirectory(artifactsDir, scope));
		if (store.#directory === undefined) return store;
		let names: string[];
		try {
			names = await fs.readdir(store.#directory);
		} catch (error) {
			if (isEnoent(error)) return store;
			throw error;
		}
		// Older hosts ignore sidecars and still read the topic body.
		const sidecars = new Set(names.filter(name => name.endsWith(".title") || name.endsWith(".aside")));
		for (const name of names.sort()) {
			if (!name.endsWith(".json")) continue;
			const stored = await readRecord(path.join(store.#directory, name));
			if (!stored) continue;
			const titleName = titleFileName(stored.record.id);
			const title = sidecars.has(titleName) ? await readTitle(path.join(store.#directory, titleName)) : undefined;
			const aside = sidecars.has(`entry-${stored.record.id}.aside`);
			const record = title === undefined ? stored.record : { ...stored.record, title };
			// Recovery is only a view. CAS must compare the original disk bytes,
			// and the live writer's lease prevents a recovered view stealing a turn.
			store.#records.set(stored.record.id, snapshotRecord(aside ? { ...record, aside: true } : record, true));
			store.#revisions.set(stored.record.id, stored.revision);
		}
		store.#preferences = await readPreferences(path.join(store.#directory, PREFERENCES_FILE));
		store.#refreshSnapshot();
		return store;
	}

	getRecords(): readonly BtwHistoryRecord[] {
		return this.#snapshot;
	}

	getPreferences(): BtwSidePreferences {
		return this.#preferences;
	}

	async setPreferences(next: BtwSidePreferences): Promise<void> {
		if (this.#writeError) throw this.#writeError;
		const saved = parsePreferences({
			...(next.model ? { model: { provider: next.model.provider, id: next.model.id } } : {}),
			...(next.allowReadTools !== undefined ? { allowReadTools: next.allowReadTools } : {}),
		});
		if (this.#directory === undefined) {
			this.#preferences = saved;
			return;
		}
		const directory = this.#directory;
		const content = `${JSON.stringify(saved)}\n`;
		const write = this.#pending.then(async () => {
			if (this.#writeError) throw this.#writeError;
			await fs.mkdir(directory, { recursive: true, mode: 0o700 });
			if (process.platform !== "win32") await fs.chmod(directory, 0o700);
			await writeFileAtomically(path.join(directory, PREFERENCES_FILE), content);
			this.#preferences = saved;
		});
		this.#pending = write.catch(error => {
			this.#writeError ??= toError(error);
			for (const lease of this.#leases.values()) lease.release();
			this.#leases.clear();
		});
		await write;
	}

	async delete(id: string): Promise<boolean> {
		if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) {
			throw new Error("Invalid BTW history record id");
		}
		if (this.#writeError) throw this.#writeError;
		if (this.#directory === undefined) {
			const existing = this.#records.get(id);
			if (!existing || getBtwLatestTurn(existing).status === "running") return false;
			this.#records.delete(id);
			this.#refreshSnapshot();
			return true;
		}
		const directory = this.#directory;
		let deleted = false;
		const write = this.#pending.then(async () => {
			if (this.#writeError) throw this.#writeError;
			const existing = this.#records.get(id);
			if (!existing || getBtwLatestTurn(existing).status === "running") return;
			const filePath = path.join(directory, recordFileName(id));
			let lease = this.#leases.get(id);
			let ownsLease = false;
			if (!lease) {
				lease = await acquireFileLock(filePath);
				ownsLease = true;
			}
			try {
				const stored = await readRecord(filePath);
				if (stored?.revision !== this.#revisions.get(id)) {
					throw new BtwHistoryConflictError(id);
				}
				await Promise.all([
					fs.rm(filePath, { force: true }),
					fs.rm(path.join(directory, titleFileName(id)), { force: true }),
					fs.rm(path.join(directory, `entry-${id}.aside`), { force: true }),
				]);
				this.#revisions.delete(id);
				this.#records.delete(id);
				this.#refreshSnapshot();
				deleted = true;
			} finally {
				if (ownsLease) {
					lease.release();
				} else {
					lease.release();
					this.#leases.delete(id);
				}
			}
		});
		this.#pending = write.catch(error => {
			this.#writeError ??= toError(error);
			for (const lease of this.#leases.values()) lease.release();
			this.#leases.clear();
		});
		await write;
		return deleted;
	}

	upsert(record: BtwHistoryRecord): Promise<void> {
		return this.#upsert(record, false);
	}

	/** Retry a failed checkpoint against the original revision, without rebasing onto disk changes. */
	retry(record: BtwHistoryRecord): Promise<void> {
		return this.#upsert(record, true);
	}

	async #upsert(record: BtwHistoryRecord, retry: boolean): Promise<void> {
		if (this.#writeError && !retry) throw this.#writeError;
		// Capture before yielding: callers may keep mutating their streaming record.
		const { title, aside, ...fields } = record;
		const saved = snapshotRecord(parseRecord(fields));
		const snapshot = title === undefined && !aside
			? saved
			: Object.freeze({ ...saved, ...(title !== undefined && { title }), ...(aside && { aside }) });
		if (this.#directory === undefined) {
			this.#records.set(snapshot.id, snapshot);
			this.#refreshSnapshot();
			return;
		}
		const directory = this.#directory;
		const content = `${JSON.stringify(saved)}\n`;
		const write = this.#pending.then(async () => {
			// Reset only at this queue boundary: earlier attempts and their error
			// handlers must settle before an explicit retry can recover the store.
			if (retry) this.#writeError = undefined;
			if (this.#writeError) throw this.#writeError;
			await fs.mkdir(directory, { recursive: true, mode: 0o700 });
			if (process.platform !== "win32") await fs.chmod(directory, 0o700);
			const filePath = path.join(directory, recordFileName(snapshot.id));
			let lease = this.#leases.get(snapshot.id);
			if (!lease) {
				lease = await acquireFileLock(filePath);
				this.#leases.set(snapshot.id, lease);
			}
			// Compare while holding the topic lease, including on owner checkpoints.
			// Missing records and new-id collisions are conflicts, not blind inserts.
			const stored = await readRecord(filePath);
			if (stored?.revision !== this.#revisions.get(snapshot.id)) {
				throw new BtwHistoryConflictError(snapshot.id);
			}
			if (!stored) {
				// The title never changes, so it is written once, before the record is
				// visible; a stale sidecar from a vanished record must not title a new one.
				const titlePath = path.join(directory, titleFileName(snapshot.id));
				if (title === undefined) await fs.rm(titlePath, { force: true });
				else await writeFileAtomically(titlePath, title);
				const asidePath = path.join(directory, `entry-${snapshot.id}.aside`);
				if (aside) await writeFileAtomically(asidePath, "");
				else await fs.rm(asidePath, { force: true });
			}
			await writeFileAtomically(filePath, content);
			this.#revisions.set(snapshot.id, new Bun.CryptoHasher("sha256").update(content).digest("hex"));
			this.#records.set(snapshot.id, snapshot);
			this.#refreshSnapshot();
			if (getBtwLatestTurn(snapshot).status !== "running") {
				lease.release();
				this.#leases.delete(snapshot.id);
			}
		});
		// Keep the queue handled while retaining the original failure for callers
		// and every later flush/upsert until an explicit retry. A successful drain must not hide data loss.
		this.#pending = write.catch(error => {
			this.#writeError ??= toError(error);
			// A sticky failure prevents all later terminal writes, so release every
			// topic this store owns rather than stranding another running lease.
			for (const lease of this.#leases.values()) lease.release();
			this.#leases.clear();
		});
		await write;
	}

	async flush(): Promise<void> {
		let pending: Promise<void>;
		do {
			pending = this.#pending;
			await pending;
		} while (pending !== this.#pending);
		if (this.#writeError) throw this.#writeError;
	}

	#refreshSnapshot(): void {
		this.#snapshot = Object.freeze(
			[...this.#records.values()].sort(
				(a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
			),
		);
	}
}
