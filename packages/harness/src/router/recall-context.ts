import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export function recallRequestContext(ctx: ExtensionContext): {
	sessionId?: string;
	cwd?: string;
	projectTrusted?: boolean;
} {
	const loose = ctx as ExtensionContext & {
		sessionManager?: { getSessionId?: () => string };
		isProjectTrusted?: () => boolean;
	};
	const sessionId = loose.sessionManager?.getSessionId?.();
	const cwd = typeof ctx.cwd === "string" && ctx.cwd.trim() ? ctx.cwd.trim() : undefined;
	return {
		...(sessionId ? { sessionId } : {}),
		...(cwd ? { cwd } : {}),
		projectTrusted: loose.isProjectTrusted?.() === true,
	};
}
