import type { PermissionMode } from "@drone/shared";

export interface ChildPermissionContext {
	readonly parentSessionId: string;
	readonly botName: string;
	readonly effectiveMode: PermissionMode;
	readonly taskSummary?: string;
}

/** Session-local map shared by Pi event handlers; entries are removed with their child session. */
export class ChildPermissionContextRegistry {
	private readonly entries = new Map<string, ChildPermissionContext>();

	register(childSessionId: string, context: ChildPermissionContext): () => void {
		this.entries.set(childSessionId, context);
		return () => {
			if (this.entries.get(childSessionId) === context) this.entries.delete(childSessionId);
		};
	}

	get(sessionId: string | undefined): ChildPermissionContext | undefined {
		return sessionId ? this.entries.get(sessionId) : undefined;
	}
}

/** Child permission can inherit full access only from a full-access, interactive parent at depth one. */
export function resolveChildPermissionMode(
	request: {
		permission: "ask" | "full";
		depth: number;
		parentHasUser: boolean;
		parentSessionId?: string;
	},
	parentMode?: (sessionId: string) => PermissionMode,
): PermissionMode {
	if (request.permission !== "full" || request.depth !== 1 || !request.parentHasUser) return "default";
	if (!request.parentSessionId || parentMode?.(request.parentSessionId) !== "fullAccess") return "default";
	return "fullAccess";
}

/** Compress caller-provided task context before it is placed on a permission or ask card. */
export function summarizeChildTask(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const summary = value.replaceAll(/\s+/gu, " ").trim();
	if (!summary) return undefined;
	return summary.length <= 160 ? summary : `${summary.slice(0, 157).trimEnd()}…`;
}
