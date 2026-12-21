import type { DesktopBtwAction } from "./modes/controllers/btw-controller";
import type { InteractiveMode } from "./modes/interactive-mode";

function decode(action: unknown): DesktopBtwAction | undefined {
	if (!action || typeof action !== "object" || !("kind" in action)) return;
	const id = "id" in action && typeof action.id === "string" && action.id ? action.id : undefined;
	switch (action.kind) {
		case "start":
		case "follow": {
			if (!("text" in action) || typeof action.text !== "string" || action.text.includes("omp-paste:")) return;
			const refs = "refs" in action ? action.refs : undefined;
			if (refs !== undefined && typeof refs !== "string") return;
			const text = action.text;
			if (action.kind === "start") return { kind: "start", text, refs };
			return id ? { kind: "follow", id, text, refs } : undefined;
		}
		case "stop":
		case "retry":
		case "branch":
		case "inject":
		case "delete":
			return id && "turn" in action && typeof action.turn === "string"
				? { kind: action.kind, id, turn: action.turn }
				: undefined;
		case "set_model": {
			const keys = Object.keys(action);
			if (keys.length === 1) return { kind: "set_model" };
			if (
				keys.length === 3 &&
				"provider" in action &&
				typeof action.provider === "string" &&
				action.provider.length > 0 &&
				"modelId" in action &&
				typeof action.modelId === "string" &&
				action.modelId.length > 0
			) {
				return { kind: "set_model", provider: action.provider, modelId: action.modelId };
			}
			return undefined;
		}
		case "set_permission":
			return "mode" in action && (action.mode === "readonly" || action.mode === "none")
				? { kind: "set_permission", mode: action.mode }
				: undefined;
	}
}

export async function sideAction(
	mode: InteractiveMode,
	action: unknown,
	current: () => boolean,
	branchCurrent = current,
) {
	const decoded = decode(action);
	if (!decoded) return { ok: false };
	try {
		return await mode.desktopSide.desktopAction(decoded, current, branchCurrent);
	} catch {
		return { ok: false };
	}
}

export function sideSnapshot(mode: InteractiveMode) {
	return mode.desktopSide.desktopSnapshot();
}
