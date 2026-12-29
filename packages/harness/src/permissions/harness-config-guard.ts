import { createHash } from "node:crypto";
import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { PermissionRequestMeta } from "@gyoungwe/drone-contracts/permissions";
import { confirmViaUi } from "./confirm.ts";
import type { PermissionEvalDeps } from "./evaluate.ts";
import { isProtectedHarnessBashCommand, isProtectedHarnessPath } from "./harness-config-paths.ts";
import { PATH_INPUT_KEYS, readCtxTaintContext, WRITE_TOOL_NAMES } from "./taint-guard.ts";

export { isProtectedHarnessBashCommand, isProtectedHarnessPath } from "./harness-config-paths.ts";

export const EXPLICIT_HARNESS_WRITE_TOOLS = new Set(["harness_apply_override", "harness_reset"]);
export const UI_CUSTOM_WRITE_TOOLS = new Set([
	"ui_propose_customization",
	"ui_apply_customization",
	"ui_reset_customization",
	"ui_import_view",
]);
export const CHILD_SESSION_CONTEXT_PROP = "__droneChildSession";
export const READONLY_SESSION_CONTEXT_PROP = "__droneReadOnly";

const CONFIRM_TTL_MS = 60_000;
const MAX_PREVIEW_ENTRIES = 64;
const confirmedInputs = new WeakMap<object, { digest: string; expiresAt: number }>();
const proposalPreviews = new Map<string, string>();

function inputDigest(value: unknown): string {
	const json = JSON.stringify(value, (_key, item: unknown) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: item,
	);
	return createHash("sha256")
		.update(json ?? "undefined")
		.digest("hex");
}

export function registerHarnessProposalPreview(proposalHash: string, detail: string): void {
	while (proposalPreviews.size >= MAX_PREVIEW_ENTRIES) {
		const oldest = proposalPreviews.keys().next().value;
		if (!oldest) break;
		proposalPreviews.delete(oldest);
	}
	proposalPreviews.set(proposalHash, detail);
}

export function deleteHarnessProposalPreview(proposalHash: string): void {
	proposalPreviews.delete(proposalHash);
}

export function markHarnessToolInputConfirmed(input: unknown): void {
	if (input && typeof input === "object") {
		confirmedInputs.set(input, { digest: inputDigest(input), expiresAt: Date.now() + CONFIRM_TTL_MS });
	}
}

export function consumeHarnessToolInputConfirmed(input: unknown): boolean {
	if (!input || typeof input !== "object") return false;
	const entry = confirmedInputs.get(input);
	if (!entry) return false;
	confirmedInputs.delete(input);
	return Date.now() <= entry.expiresAt && inputDigest(input) === entry.digest;
}

export function isRestrictedHarnessSession(ctx: unknown): string | undefined {
	if (!ctx || typeof ctx !== "object") return undefined;
	const record = ctx as Record<string, unknown>;
	if (
		record[CHILD_SESSION_CONTEXT_PROP] === true ||
		record.isChildSession === true ||
		record.childSession === true
	) {
		return "child/subagent session";
	}
	if (
		record[READONLY_SESSION_CONTEXT_PROP] === true ||
		record.readOnly === true ||
		record.readonly === true
	) {
		return "read-only bot session";
	}
	const sessionFile = (
		record.sessionManager as { getSessionFile?: () => string | undefined } | undefined
	)?.getSessionFile?.();
	if (typeof sessionFile === "string" && /(?:^|[/\\])subagent-sessions(?:[/\\]|$)/iu.test(sessionFile)) {
		return "child/subagent session";
	}
	return undefined;
}

function extractWriteToolPaths(input: Record<string, unknown>): string[] {
	const paths: string[] = [];
	for (const key of PATH_INPUT_KEYS) {
		const value = input[key];
		if (typeof value === "string" && value.trim()) paths.push(value.trim());
	}
	for (const patchKey of ["patch", "input", "diff"] as const) {
		const text = input[patchKey];
		if (typeof text !== "string") continue;
		for (const match of text.matchAll(
			/^(?:\*\*\* (?:Add|Update|Delete|Move to) File:|\+\+\+ [ab]\/|--- [ab]\/)\s*(.+)$/gmu,
		)) {
			const file = match[1]?.trim();
			if (file && file !== "/dev/null") paths.push(file);
		}
	}
	return paths;
}

export async function guardHarnessConfigToolCall(
	event: ToolCallEvent,
	ctx: ExtensionContext,
	deps: PermissionEvalDeps,
	projectRoot: string | null,
): Promise<{ block: true; reason: string } | undefined> {
	const input =
		event.input && typeof event.input === "object" ? (event.input as Record<string, unknown>) : {};
	const base = projectRoot ?? ctx.cwd;

	if (WRITE_TOOL_NAMES.has(event.toolName)) {
		for (const rawPath of extractWriteToolPaths(input)) {
			if (isProtectedHarnessPath(rawPath, deps.agentDir, base)) {
				return {
					block: true,
					reason:
						"Blocked: direct write/edit to protected harness configuration is forbidden. Use harness_inspect, harness_propose_edit, harness_apply_override, or harness_reset.",
				};
			}
		}
		return undefined;
	}

	if (event.toolName === "bash") {
		const command = typeof input.command === "string" ? input.command : "";
		if (command && isProtectedHarnessBashCommand(command, deps.agentDir, base)) {
			return {
				block: true,
				reason:
					"Blocked: bash commands must not directly modify protected harness configuration files or seals. Use the controlled harness_* tools instead.",
			};
		}
		return undefined;
	}

	if (UI_CUSTOM_WRITE_TOOLS.has(event.toolName)) {
		const restricted = deps.isChildSession?.() ? "child/subagent session" : isRestrictedHarnessSession(ctx);
		if (restricted) {
			return {
				block: true,
				reason: `Blocked: ${event.toolName} is forbidden in ${restricted}.`,
			};
		}
		return undefined;
	}

	if (EXPLICIT_HARNESS_WRITE_TOOLS.has(event.toolName)) {
		if (deps.tainted?.() === true || readCtxTaintContext(ctx)?.tainted === true) {
			return {
				block: true,
				reason: `Blocked: ${event.toolName} is unconditionally denied in tainted sessions.`,
			};
		}
		const restricted = deps.isChildSession?.() ? "child/subagent session" : isRestrictedHarnessSession(ctx);
		if (restricted) {
			return {
				block: true,
				reason: `Blocked: ${event.toolName} is forbidden in ${restricted}.`,
			};
		}
		// Security invariant: explicitActions are NEVER exempted by fullAccess, sessionAllowed, or config.enabled.
		const title = `Harness explicit action: ${event.toolName}`;
		const hash = typeof input.proposalHash === "string" ? input.proposalHash : "";
		const preview = hash ? proposalPreviews.get(hash) : undefined;
		const detail = (preview ?? JSON.stringify(input, null, 2)).slice(0, 1200);
		const meta: PermissionRequestMeta = { kind: "command", explicit: true, sessionOnly: true };
		let allowed = false;
		try {
			allowed = deps.confirm
				? await deps.confirm(title, detail, meta)
				: await confirmViaUi(ctx, title, detail, meta, {
						agentDir: deps.agentDir,
						projectRoot,
						sessionAllowed: deps.sessionAllowed,
					});
		} catch {
			allowed = false;
		}
		if (!allowed) {
			return {
				block: true,
				reason: `Blocked: explicit user confirmation is required for ${event.toolName} (never exempted by fullAccess).`,
			};
		}
		markHarnessToolInputConfirmed(event.input);
	}

	return undefined;
}
