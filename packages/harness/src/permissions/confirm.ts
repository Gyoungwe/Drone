import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { rememberProjectPattern } from "./workspaces.ts";

export type PermissionRequestKind = "path" | "command" | "bot-definition" | "other";

export interface PermissionRequestMeta {
	kind: PermissionRequestKind;
	explicit?: boolean;
	sessionOnly?: boolean;
}

export type PermissionConfirm = (
	title: string,
	message: string,
	meta?: PermissionRequestMeta,
) => Promise<boolean>;

export const PERMISSION_OPTION_ONCE = "Allow once";
export const PERMISSION_OPTION_SESSION = "Allow for this session";
export const PERMISSION_OPTION_PROJECT = "Allow for this project";
export const PERMISSION_OPTION_DENY = "Deny";

export interface UiConfirmContext {
	readonly agentDir: string;
	readonly projectRoot: string | null;
	readonly sessionAllowed: Set<string>;
}

/**
 * Confirm a tool call via Pi's `ctx.ui.select(..., { blockedKind: "permission" })` (or `ctx.ui.confirm`
 * when `select` is unavailable on a minimal UI context).
 *
 * Security invariant: `!ctx.hasUI` (`hasUI === false`), missing `ctx.ui`, user cancel (`undefined`),
 * or any thrown error MUST fail closed (`false`).
 */
export async function confirmViaUi(
	ctx: ExtensionContext,
	title: string,
	detail: string,
	meta: PermissionRequestMeta,
	state: UiConfirmContext,
): Promise<boolean> {
	if (!meta.explicit && state.sessionAllowed.has(title)) return true;
	if (ctx.hasUI === false || !ctx.ui) return false;
	try {
		if (typeof ctx.ui.select === "function") {
			const canRememberProject = !meta.sessionOnly && !meta.explicit && Boolean(state.projectRoot);
			const options = [
				PERMISSION_OPTION_ONCE,
				PERMISSION_OPTION_SESSION,
				...(canRememberProject ? [PERMISSION_OPTION_PROJECT] : []),
				PERMISSION_OPTION_DENY,
			];
			const prompt = detail ? `${title}\n\n${detail}` : title;
			const choice = await ctx.ui.select(prompt, options, { blockedKind: "permission" });
			if (choice === PERMISSION_OPTION_ONCE) return true;
			if (choice === PERMISSION_OPTION_SESSION) {
				if (!meta.explicit) state.sessionAllowed.add(title);
				return true;
			}
			if (choice === PERMISSION_OPTION_PROJECT && canRememberProject && state.projectRoot) {
				state.sessionAllowed.add(title);
				rememberProjectPattern(state.agentDir, state.projectRoot, title);
				return true;
			}
			return false;
		}
		if (typeof ctx.ui.confirm === "function") {
			return Boolean(await ctx.ui.confirm(title, detail, { blockedKind: "permission" }));
		}
		return false;
	} catch {
		return false;
	}
}
