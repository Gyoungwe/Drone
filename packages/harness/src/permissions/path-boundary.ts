import { realpath } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type {
	PermissionAction,
	PermissionAuditEntry,
	PermissionConfig,
	PermissionMode,
} from "@gyoungwe/drone-contracts/permissions";
import type { PermissionAuditLog } from "./audit.ts";
import { toolTargetPath } from "./paths.ts";
import { taskWriteAllowed } from "./task-consent.ts";
import { isTemporaryPath } from "./tmp-zone.ts";
import type { WorkspacesConfig } from "./workspaces.ts";

export const READ_TOOLS = new Set(["read", "ls", "show_image", "deliver_files"]);
export const WRITE_TOOLS = new Set(["edit", "write"]);
export const PATH_TOOLS = new Set([...READ_TOOLS, ...WRITE_TOOLS]);

export interface PathBoundaryResult {
	action: PermissionAction;
	patternText: string | null;
	outside: boolean;
	boundary?: PermissionAuditEntry["boundary"];
}

export function evaluatePathBoundary(
	toolName: string,
	matchText: string | null,
	base: string | undefined,
	projectRoot: string | null,
	action: PermissionAction,
	config: PermissionConfig,
	loadWorkspaces: () => WorkspacesConfig,
): PathBoundaryResult {
	let nextAction = action;
	let patternText: string | null = matchText;
	let outside = false;
	let boundary: PermissionAuditEntry["boundary"];
	if (!PATH_TOOLS.has(toolName) || !matchText) return { action: nextAction, patternText, outside };
	const abs = toolTargetPath(matchText, base);
	if (abs !== null && isTemporaryPath(abs)) {
		patternText = abs;
		if (nextAction === "allow") {
			nextAction = config.outside.temporary;
			if (nextAction !== "allow") boundary = "temporary";
		}
	} else if (projectRoot && abs !== null) {
		const roots = [projectRoot, ...(loadWorkspaces().projects[projectRoot]?.roots ?? [])];
		const inside = roots.some((root) => {
			const rel = relative(root, abs);
			return !rel.startsWith("..") && !isAbsolute(rel);
		});
		patternText = abs;
		if (!inside) {
			outside = true;
			if (nextAction === "allow") {
				nextAction = READ_TOOLS.has(toolName) ? config.outside.read : config.outside.write;
			}
			if (nextAction !== "allow") boundary = READ_TOOLS.has(toolName) ? "outside-read" : "outside-write";
		}
	}
	return { action: nextAction, patternText, outside, boundary };
}

export async function allowProjectOrTaskWrite(
	event: ToolCallEvent,
	ctx: ExtensionContext,
	config: PermissionConfig,
	deps: { readonly audit: PermissionAuditLog; readonly manualProjectEdits: () => boolean },
	opts: { projectRoot: string | null; patternText: string | null; outside: boolean; mode: PermissionMode },
): Promise<boolean> {
	if (!WRITE_TOOLS.has(event.toolName) || !opts.patternText || config.rules[event.toolName] !== "ask") {
		return false;
	}
	const { projectRoot, patternText, outside, mode } = opts;
	if (
		config.autoApproveProjectEdits &&
		!deps.manualProjectEdits() &&
		(mode as string) !== "strict" &&
		projectRoot &&
		!outside &&
		(!isTemporaryPath(patternText) || config.outside.temporary === "allow") &&
		(await realpath(projectRoot).then(
			(root) => taskWriteAllowed([root], patternText),
			() => false,
		))
	) {
		deps.audit.record({
			t: new Date().toISOString(),
			sessionId: ctx.sessionManager?.getSessionId(),
			tool: event.toolName,
			action: "ask",
			text: `[automatic-project-edit] ${patternText}`.slice(0, 500),
			cwd: ctx.cwd,
		});
		return true;
	}
	return false;
}
