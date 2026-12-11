import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export function recallRequestContext(ctx: ExtensionContext): {
	sessionId?: string;
	projectTrusted?: boolean;
} {
	const loose = ctx as ExtensionContext & {
		sessionManager?: { getSessionId?: () => string };
		isProjectTrusted?: () => boolean;
	};
	const sessionId = loose.sessionManager?.getSessionId?.();
	return {
		...(sessionId ? { sessionId } : {}),
		projectTrusted: loose.isProjectTrusted?.() === true,
	};
}
