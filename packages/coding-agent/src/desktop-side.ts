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
			let suffix = "";
			if (typeof refs === "string") suffix = refs;
			else if (Array.isArray(refs) && refs.every((ref): ref is string => typeof ref === "string")) suffix = refs.join("\n");
			else if (refs !== undefined) return;
			const text = suffix && action.text ? `${action.text}\n${suffix}` : suffix || action.text;
			if (action.kind === "start") return { kind: "start", text };
			return id ? { kind: "follow", id, text } : undefined;
		}
		case "stop":
		case "retry":
		case "branch":
		case "inject":
			return id && "turn" in action && typeof action.turn === "string"
				? { kind: "inject", id, turn: action.turn }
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
