import { join, resolve } from "node:path";
import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { PermissionRequestMeta } from "@gyoungwe/drone-contracts/permissions";
import { confirmViaUi } from "./confirm.ts";
import type { PermissionEvalDeps } from "./evaluate.ts";
import { canonicalizeTargetSync, isInsideRoot, toolTargetPath } from "./paths.ts";

const WRITE_TOOLS = new Set(["write", "edit"]);
export const EXPLICIT_HARNESS_WRITE_TOOLS = new Set(["harness_apply_override", "harness_reset"]);

const confirmedInputs = new WeakSet<object>();

export function markHarnessToolInputConfirmed(input: unknown): void {
	if (input && typeof input === "object") confirmedInputs.add(input);
}

export function consumeHarnessToolInputConfirmed(input: unknown): boolean {
	if (!input || typeof input !== "object" || !confirmedInputs.has(input)) return false;
	confirmedInputs.delete(input);
	return true;
}

function normalizePosixLower(path: string): string {
	return path.normalize("NFC").replaceAll("\\", "/").toLowerCase();
}

function isProtectedProjectSegment(path: string): boolean {
	const lower = normalizePosixLower(path);
	const parts = lower.split("/");
	for (let i = 0; i < parts.length; i++) {
		if (parts[i] !== ".pi") continue;
		const next = parts[i + 1];
		if (
			next === "drone-harness.json" ||
			next === "drone-prompts" ||
			next === ".seal.json" ||
			next === ".history"
		) {
			return true;
		}
	}
	return false;
}

function isProtectedGlobalHarnessPath(agentDir: string, candidate: string): boolean {
	const rawRoot = resolve(agentDir, "drone", "harness");
	const realRoot = canonicalizeTargetSync(rawRoot) ?? rawRoot;
	const targetNorm = normalizePosixLower(candidate);
	const rootNorms = [normalizePosixLower(rawRoot), normalizePosixLower(realRoot)];
	if (rootNorms.some((root) => targetNorm === root || targetNorm.startsWith(`${root}/`))) {
		return true;
	}
	return isInsideRoot(rawRoot, candidate) || isInsideRoot(realRoot, candidate);
}

export function isProtectedHarnessPath(rawPath: string, agentDir: string, base: string | undefined): boolean {
	let resolved: string | null;
	try {
		resolved = toolTargetPath(rawPath, base ?? process.cwd());
	} catch {
		return true;
	}
	if (!resolved) return false;
	const canonical = canonicalizeTargetSync(resolved);
	// Fail-closed on dangling symlinks or unresolvable paths that look like harness files.
	if (!canonical) {
		return isProtectedGlobalHarnessPath(agentDir, resolved) || isProtectedProjectSegment(resolved);
	}
	return (
		isProtectedGlobalHarnessPath(agentDir, resolved) ||
		isProtectedGlobalHarnessPath(agentDir, canonical) ||
		isProtectedProjectSegment(resolved) ||
		isProtectedProjectSegment(canonical)
	);
}

const BASH_PROTECTED_PATTERNS = [
	/drone\/harness(?:\/|$|[\s"'`;|&>])/iu,
	/drone\\harness(?:\\|$|[\s"'`;|&>])/iu,
	/drone-harness\.json/iu,
	/drone-prompts(?:\/|\\|$|[\s"'`;|&>])/iu,
	/\.pi(?:\/|\\)\.seal\.json/iu,
	/\.pi(?:\/|\\)\.history(?:\/|\\|$|[\s"'`;|&>])/iu,
];

function extractBashPathCandidates(command: string): string[] {
	const tokens = command.match(/(?:"[^"]*"|'[^']*'|[^\s;|&><()`]+)/gu) ?? [];
	return tokens
		.map((token) => token.replaceAll(/^["']|["']$/gu, ""))
		.filter(
			(token) => token.length > 0 && (token.includes("/") || token.includes("\\") || token.startsWith("~")),
		);
}

export function isProtectedHarnessBashCommand(
	command: string,
	agentDir: string,
	base: string | undefined,
): boolean {
	if (BASH_PROTECTED_PATTERNS.some((pattern) => pattern.test(command))) return true;
	const globalHarnessDir = normalizePosixLower(join(resolve(agentDir), "drone", "harness"));
	if (normalizePosixLower(command).includes(globalHarnessDir)) return true;
	for (const token of extractBashPathCandidates(command)) {
		if (isProtectedHarnessPath(token, agentDir, base)) return true;
	}
	return false;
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

	if (WRITE_TOOLS.has(event.toolName)) {
		const rawPath = typeof input.path === "string" ? input.path : "";
		if (rawPath && isProtectedHarnessPath(rawPath, deps.agentDir, base)) {
			return {
				block: true,
				reason:
					"Blocked: direct write/edit to protected harness configuration is forbidden. Use harness_inspect, harness_propose_edit, harness_apply_override, or harness_reset.",
			};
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

	if (EXPLICIT_HARNESS_WRITE_TOOLS.has(event.toolName)) {
		// Security invariant: explicitActions are NEVER exempted by fullAccess, sessionAllowed, or config.enabled.
		const title = `Harness explicit action: ${event.toolName}`;
		const detail = JSON.stringify(input, null, 2).slice(0, 1200);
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
