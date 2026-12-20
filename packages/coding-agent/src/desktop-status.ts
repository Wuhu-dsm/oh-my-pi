import { resolveUsedFraction, RETRY_AFTER_WINDOW_ID, type Usage, type UsageReport } from "@oh-my-pi/pi-ai";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { InteractiveMode } from "./modes/interactive-mode";
import { cfgComposerTokenRate } from "./modes/settings";
import { sanitizeStatusText } from "./modes/view-model/chrome/shared";
import type { AgentSession } from "./session/agent-session";
import { computeSessionContextBreakdown } from "./session/context-usage-runtime";
import { buildSessionContextView } from "./session/context-view";
import type { SessionEntry } from "./session/session-entries";
import { limitMatchesActiveAccount, sessionActiveAccount } from "./slash-commands/helpers/active-oauth-account";

interface Totals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
	cost: number;
	requests: number;
	incomplete: boolean;
}

interface ModelTotals extends Totals {
	provider: string;
	model: string;
}

interface Context {
	used: number;
	limit: number;
	threshold?: number;
	categories: { id: string; tokens: number }[];
}

interface Quota {
	provider: string;
	model: string;
	windows: { label: string; remaining: number; resetsInMinutes?: number; weekly: boolean }[];
}

interface Spend {
	total: number;
	days: number[];
	incomplete: boolean;
}

interface DesktopStatus {
	active: { provider: string; model: string } | null;
	context: Context | null;
	session: Totals | null;
	models: ModelTotals[];
	spend: Spend | null;
	quotas: Quota[];
	rate: number | null;
	location: { branch: string | null } | null;
}

interface Ledger {
	session: Totals | null;
	models: ModelTotals[];
	spend: Spend | null;
	started: boolean;
}

function totals(): Totals {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0, requests: 0, incomplete: false };
}

function nonnegative(value: number | undefined): value is number {
	return value !== undefined && Number.isFinite(value) && value >= 0;
}

function recorded(usage: Usage | undefined): usage is Usage {
	return usage !== undefined && nonnegative(usage.input) && nonnegative(usage.output) &&
		nonnegative(usage.cacheRead) && nonnegative(usage.cacheWrite) &&
		nonnegative(usage.totalTokens) && nonnegative(usage.cost?.total);
}

function add(target: Totals, usage: Usage): void {
	// The provider's uncached input excludes both cache reads and writes.
	const input = usage.input + usage.cacheRead + usage.cacheWrite;
	target.input += input;
	target.output += usage.output;
	target.cacheRead += usage.cacheRead;
	target.cacheWrite += usage.cacheWrite;
	target.total += input + usage.output;
	target.cost += usage.cost.total;
	target.requests++;
	target.incomplete ||= usage.tokensMissing === true;
}

/** `starts` contains local calendar boundaries, also on days with a DST change. */
function readLedger(entries: readonly SessionEntry[], starts: readonly number[], tomorrow: number): Ledger {
	let session: Totals | null = null;
	let spend: Spend | null = null;
	const today = starts.at(-1) ?? tomorrow;
	let started = false;
	const models = new Map<string, ModelTotals>();
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "user") started = true;
		const call = entry.type === "model_usage" ? entry :
			entry.type === "message" && entry.message.role === "assistant" ? entry.message : undefined;
		if (!call || !recorded(call.usage)) continue;
		// Synthetic notices and failures without a usage frame are not billed requests.
		if (call.usage.totalTokens === 0 && call.usage.cost.total === 0 && !call.usage.tokensMissing) continue;
		add(session ??= totals(), call.usage);
		const time = Date.parse(entry.timestamp);
		if (time < tomorrow) {
			const day = starts.findLastIndex(start => time >= start);
			if (day >= 0) {
				spend ??= { total: 0, days: Array<number>(starts.length).fill(0), incomplete: false };
				spend.days[day] = (spend.days[day] ?? 0) + call.usage.cost.total;
				spend.total += call.usage.cost.total;
				spend.incomplete ||= call.usage.tokensMissing === true;
			}
		}
		if (!(time >= today && time < tomorrow) || !call.provider || !call.model) continue;
		const key = `${call.provider}\0${call.model}`;
		let row = models.get(key);
		if (!row) {
			row = { provider: call.provider, model: call.model, ...totals() };
			models.set(key, row);
		}
		add(row, call.usage);
	}
	return { session, models: [...models.values()].sort((a, b) => b.total - a.total), spend, started };
}

const ledgers = new WeakMap<AgentSession, { head?: SessionEntry; tail?: SessionEntry; today: number; ledger: Ledger }>();

function ledgerFor(session: AgentSession, now: number): Ledger {
	const day = new Date(now);
	day.setHours(0, 0, 0, 0);
	const today = day.getTime();
	const entries = session.sessionManager.getEntriesView();
	const head = entries[0];
	const tail = entries.at(-1);
	const cached = ledgers.get(session);
	if (cached && cached.today === today && cached.head === head && cached.tail === tail) return cached.ledger;
	day.setDate(day.getDate() + 1);
	const tomorrow = day.setHours(0, 0, 0, 0);
	const starts = Array.from({ length: 30 }, () => {
		day.setDate(day.getDate() - 1);
		return day.setHours(0, 0, 0, 0);
	}).reverse();
	const ledger = readLedger(entries, starts, tomorrow);
	ledgers.set(session, { head, tail, today, ledger });
	return ledger;
}

interface ContextSample {
	model: AgentSession["model"];
	prompt: AgentSession["systemPrompt"];
	tools: AgentSession["agent"]["state"]["tools"];
	messages: AgentSession["messages"];
	last: AgentSession["messages"][number] | undefined;
	revision: number;
	settingsRevision: number;
	context: Context | null;
}

const contexts = new WeakMap<AgentSession, ContextSample>();

function contextFor(session: AgentSession): Context | null {
	const { model, systemPrompt: prompt, messages, contextUsageRevision: revision } = session;
	const last = messages.at(-1);
	const tools = session.agent.state.tools;
	const settingsRevision = session.settings.revision;
	const cached = contexts.get(session);
	if (cached && cached.model === model && cached.messages === messages && cached.last === last && cached.tools === tools &&
		cached.prompt === prompt && cached.revision === revision && cached.settingsRevision === settingsRevision) {
		return cached.context;
	}
	const breakdown = computeSessionContextBreakdown(session);
	const limit = breakdown.contextWindow;
	let context: Context | null = null;
	if (Number.isFinite(limit) && limit > 0 && Number.isFinite(breakdown.usedTokens)) {
		const used = Math.max(0, Math.round(breakdown.usedTokens));
		const threshold = breakdown.thresholdTokens;
		const categories = buildSessionContextView(session, breakdown).categories;
		const weight = categories.reduce((sum, category) => sum + category.tokens, 0);
		let cumulative = 0;
		let allocated = 0;
		context = {
			used, limit, threshold,
			// Reconcile the replay estimates with OMP's anchored total, rounding cumulative boundaries.
			categories: weight > 0 && Number.isFinite(weight) ? categories.map(({ id, tokens }) => {
				cumulative += tokens;
				const next = Math.round(used * cumulative / weight);
				const count = next - allocated;
				allocated = next;
				return { id, tokens: count };
			}) : [],
		};
	}
	contexts.set(session, { model, prompt, tools, messages, last, revision, settingsRevision, context });
	return context;
}

function accountScoped(report: UsageReport): boolean {
	const meta = report.metadata;
	return Boolean(meta?.credentialId !== undefined || meta?.credentialIds !== undefined || meta?.email ||
		meta?.accountId || meta?.account_id || meta?.projectId || meta?.project_id || meta?.orgId ||
		report.limits.some(({ scope }) => scope.accountId || scope.projectId || scope.orgId));
}

function quotasFor(session: AgentSession, models: readonly ModelTotals[], now: number): Quota[] {
	const reports = session.cachedUsageReports;
	if (!reports?.length) return [];
	const model = session.model;
	const targets = new Map<string, { provider: string; model: string }>();
	if (model) targets.set(`${model.provider}\0${model.id}`, { provider: model.provider, model: model.id });
	for (const row of models) {
		const key = `${row.provider}\0${row.model}`;
		if (!targets.has(key)) targets.set(key, row);
	}
	const quotas: Quota[] = [];
	for (const target of targets.values()) {
		const providerReports = reports.filter(report => report.provider === target.provider);
		const identity = sessionActiveAccount(session.modelRegistry.authStorage, target.provider, session.sessionId);
		const windows = new Map<string, { window: Quota["windows"][number]; exact: boolean; fetchedAt: number }>();
		for (const report of providerReports) {
			for (const limit of report.limits) {
				const belongs = identity ? limitMatchesActiveAccount(report, limit, identity) :
					providerReports.length === 1 && !accountScoped(report);
				if (!belongs || limit.scope.provider !== target.provider || limit.window?.id === RETRY_AFTER_WINDOW_ID) continue;
				const scopedModel = limit.scope.modelId?.toLowerCase();
				if (scopedModel && scopedModel !== target.model.toLowerCase()) continue;
				const { remaining, limit: maximum } = limit.amount;
				const used = resolveUsedFraction(limit) ??
					(nonnegative(remaining) && nonnegative(maximum) && maximum > 0 ? 1 - remaining / maximum : undefined);
				const reset = limit.window?.resetsAt;
				if (used === undefined || !Number.isFinite(used) || used < 0 || (reset !== undefined && reset <= now)) continue;
				const id = `${limit.window?.id ?? limit.id}\0${limit.scope.tier ?? ""}`;
				const previous = windows.get(id);
				const exact = scopedModel !== undefined;
				if (previous && (previous.exact !== exact ? previous.exact : previous.fetchedAt >= report.fetchedAt)) continue;
				const weekly = limit.window?.id === "7d" || limit.scope.windowId === "7d" ||
					limit.window?.durationMs === 7 * 86_400_000;
				const label = limit.window?.label ?? limit.label;
				windows.set(id, { exact, fetchedAt: report.fetchedAt, window: {
					label: sanitizeStatusText(limit.scope.tier ? `${label} · ${limit.scope.tier}` : label),
					remaining: Math.max(0, 1 - used), weekly,
					resetsInMinutes: reset !== undefined ? Math.ceil((reset - now) / 60_000) : undefined,
				} });
			}
		}
		if (windows.size) quotas.push({
			provider: target.provider, model: target.model, windows: [...windows.values()].map(({ window }) => window),
		});
	}
	return quotas;
}

function workspace(session: AgentSession): DesktopStatus["location"] {
	// Status-line facts can schedule a pull-request lookup. Only read the local HEAD.
	try {
		const head = vcs.git(session.sessionManager.getCwd())?.headSync();
		const branch = head?.kind === "ref" ? (head.branch ?? head.refName) : undefined;
		return { branch: branch ? sanitizeStatusText(branch) : null };
	} catch {
		return { branch: null };
	}
}

/** Snapshot for the authorized root. Never trigger an auth probe, provider refresh or UI action. */
export function statusSnapshot(mode: InteractiveMode): DesktopStatus | null {
	const session = mode.session;
	if (mode.collabGuest || session.isSessionTransitioning) return null;
	const now = Date.now();
	const ledger = ledgerFor(session, now);
	const model = session.model;
	const rate = cfgComposerTokenRate.get(mode.settings) ? session.tokenRate.rate() : null;
	return {
		active: model ? { provider: model.provider, model: model.id } : null,
		context: contextFor(session), session: ledger.session, models: ledger.models, spend: ledger.spend,
		quotas: quotasFor(session, ledger.models, now), rate: rate !== null && Number.isFinite(rate) && rate > 0 ? rate : null,
		location: ledger.started ? null : workspace(session),
	};
}
