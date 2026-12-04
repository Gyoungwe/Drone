import { realpath } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { PermissionAuditEntry, PermissionAuditLog } from "./audit.ts";
import { guardBotToolCall } from "./bot-guard.ts";
import type { PermissionConfig, PermissionMode } from "./config.ts";
import { confirmViaUi, type PermissionConfirm, type PermissionRequestMeta } from "./confirm.ts";
import { irreversibleCommand, irreversibleMessage } from "./irreversible.ts";
import {
	bashAskTitle,
	evaluateBashCommand,
	evaluateBashSegment,
	evaluateRules,
	matchTextFor,
	memoryVerdict,
	type PermissionAction,
	suggestPattern,
	toolTargetPath,
} from "./pattern.ts";
import { canonicalTarget, taskWriteAllowed } from "./task-consent.ts";
import { isRmSegment, isTemporaryPath, rmSegmentExempt } from "./tmp-zone.ts";
import type { WorkspacesConfig } from "./workspaces.ts";

const READ_TOOLS = new Set(["read", "ls", "show_image", "deliver_files"]);
const WRITE_TOOLS = new Set(["edit", "write"]);
const PATH_TOOLS = new Set([...READ_TOOLS, ...WRITE_TOOLS]);

export interface PermissionEvalDeps {
	readonly agentDir: string;
	readonly projectRoot: () => string | null;
	readonly loadConfig: () => PermissionConfig;
	readonly loadWorkspaces: () => WorkspacesConfig;
	readonly audit: PermissionAuditLog;
	readonly sessionAllowed: Set<string>;
	readonly getMode: () => PermissionMode;
	readonly manualProjectEdits: () => boolean;
	readonly irreversibleMode: () => PermissionMode;
	readonly taskWriteRoots: (sessionId: string | undefined) => readonly string[] | undefined;
	readonly confirm?: PermissionConfirm;
}

/** 门控求值所依据的文本：有匹配文本的工具只看它；没有的（自定义工具）用户看到的是整份输入 */
export function evaluatedText(toolName: string, input: Record<string, unknown>): string {
	return matchTextFor(toolName, input) ?? JSON.stringify(input);
}

export async function evaluatePermissionCall(
	event: ToolCallEvent,
	ctx: ExtensionContext,
	deps: PermissionEvalDeps,
): Promise<{ block: boolean; reason: string } | undefined> {
	const projectRoot = deps.projectRoot();
	const bot = await guardBotToolCall(event, ctx, deps.agentDir, projectRoot);
	if (bot) return bot;
	const config = deps.loadConfig();
	if (!config.enabled) return;

	const mode = deps.getMode();
	const fullAccess = mode === "fullAccess";
	const input = (event.input ?? {}) as Record<string, unknown>;
	const matchText = matchTextFor(event.toolName, input);
	const base: string | undefined = projectRoot ?? ctx.cwd;
	const rmExempt = (segment: string): PermissionAction | null =>
		isRmSegment(segment) && rmSegmentExempt(segment, base) ? config.outside.temporary : null;
	const bashResult =
		event.toolName === "bash" && matchText
			? { ...evaluateBashCommand(config.rules, matchText, "ask", rmExempt), command: matchText }
			: null;
	let action: PermissionAction = bashResult
		? bashResult.action
		: evaluateRules(config.rules, event.toolName, matchText);
	const irreversible =
		bashResult && matchText && action !== "deny" && deps.irreversibleMode() !== "fullAccess"
			? irreversibleCommand(matchText)
			: undefined;
	if (irreversible) action = "ask";

	if (action === "deny") {
		if (fullAccess) {
			deps.audit.record({
				t: new Date().toISOString(),
				sessionId: ctx.sessionManager?.getSessionId(),
				tool: event.toolName,
				action: "deny",
				text: (bashResult?.segment ?? matchText ?? JSON.stringify(input)).slice(0, 500),
				cwd: ctx.cwd,
			});
			return;
		}
		return {
			block: true,
			reason: `Blocked by permission rule (${event.toolName}). The user can change this in permissions.json.`,
		};
	}

	const isPath = PATH_TOOLS.has(event.toolName);
	let patternText: string | null = matchText;
	let outside = false;
	let boundary: PermissionAuditEntry["boundary"];
	if (isPath && matchText) {
		const abs = toolTargetPath(matchText, base);
		if (abs !== null && isTemporaryPath(abs)) {
			patternText = abs;
			if (action === "allow") {
				action = config.outside.temporary;
				if (action !== "allow") boundary = "temporary";
			}
		} else if (projectRoot && abs !== null) {
			const roots = [projectRoot, ...(deps.loadWorkspaces().projects[projectRoot]?.roots ?? [])];
			const inside = roots.some((root) => {
				const rel = relative(root, abs);
				return !rel.startsWith("..") && !isAbsolute(rel);
			});
			patternText = abs;
			if (!inside) {
				outside = true;
				if (action === "allow") {
					action = READ_TOOLS.has(event.toolName) ? config.outside.read : config.outside.write;
				}
				if (action !== "allow") {
					boundary = READ_TOOLS.has(event.toolName) ? "outside-read" : "outside-write";
				}
			}
		}
	}

	if (
		action === "ask" &&
		config.autoApproveProjectEdits &&
		!deps.manualProjectEdits() &&
		(mode as string) !== "strict" &&
		projectRoot &&
		!outside &&
		WRITE_TOOLS.has(event.toolName) &&
		patternText &&
		(!isTemporaryPath(patternText) || config.outside.temporary === "allow") &&
		config.rules[event.toolName] === "ask" &&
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
		return;
	}
	if (action === "allow") return;

	const remembered =
		(projectRoot && !irreversible && deps.loadWorkspaces().projects[projectRoot]?.allowed) || [];
	const ruleAllows = (s: string) => evaluateBashSegment(config.rules, s, "ask", rmExempt) === "allow";
	const verdict = memoryVerdict(event.toolName, patternText, remembered, ruleAllows);
	if (verdict.remembered) return;

	if (
		action === "ask" &&
		WRITE_TOOLS.has(event.toolName) &&
		patternText &&
		config.rules[event.toolName] === "ask"
	) {
		const roots = deps.taskWriteRoots(ctx.sessionManager?.getSessionId());
		if (await taskWriteAllowed(roots, patternText)) {
			deps.audit.record({
				t: new Date().toISOString(),
				sessionId: ctx.sessionManager?.getSessionId(),
				tool: event.toolName,
				action: "ask",
				text: `[task-directory-consent] ${patternText}`.slice(0, 500),
				cwd: ctx.cwd,
			});
			return;
		}
	}

	if (fullAccess) {
		deps.audit.record({
			t: new Date().toISOString(),
			sessionId: ctx.sessionManager?.getSessionId(),
			tool: event.toolName,
			action: "ask",
			text: (bashResult?.segment ?? (isPath ? patternText : matchText) ?? JSON.stringify(input)).slice(
				0,
				500,
			),
			cwd: ctx.cwd,
			...(boundary ? { boundary } : {}),
		});
		return;
	}

	const bashAsk = bashResult && bashAskTitle(bashResult.command, verdict.pending, bashResult.segment);
	const title = irreversible
		? `bash: ${matchText}`
		: bashAsk
			? bashAsk.title
			: isPath && patternText
				? suggestPattern(event.toolName, { path: patternText })
				: suggestPattern(event.toolName, input);
	const target =
		isPath && patternText && isAbsolute(patternText)
			? await canonicalTarget(patternText).catch(() => patternText)
			: matchText;
	const detail = [
		irreversible && irreversibleMessage(irreversible.kind),
		target ?? JSON.stringify(input).slice(0, 500),
	]
		.filter(Boolean)
		.join("\n\n");
	const meta: PermissionRequestMeta = {
		kind: isPath ? "path" : "command",
		...(irreversible || bashAsk?.sessionOnly ? { sessionOnly: true } : {}),
	};

	let allowed = false;
	try {
		if (deps.confirm) {
			allowed = await deps.confirm(title, detail, meta);
		} else {
			allowed = await confirmViaUi(ctx, title, detail, meta, {
				agentDir: deps.agentDir,
				projectRoot,
				sessionAllowed: deps.sessionAllowed,
			});
		}
	} catch {
		allowed = false;
	}
	if (allowed) return;
	return {
		block: true,
		reason: `User denied this ${event.toolName} call (${title}). Do not retry the same action; ask the user or find another approach.`,
	};
}
