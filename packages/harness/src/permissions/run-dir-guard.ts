import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import {
	matchTextFor,
	type PermissionConfirm,
	type PermissionRequestMeta,
} from "@gyoungwe/drone-contracts/permissions";
import type { PermissionAuditLog } from "./audit.ts";
import { confirmViaUi } from "./confirm.ts";
import { suggestPattern, toolTargetPath } from "./paths.ts";

export const RUN_DIR_CONTEXT_PROP = "__droneRunDirContext";
export type RunDirGuardCategory = "outside-run-dir" | "protected-data-dir" | "unverified-bash-isolation";

export interface RunDirGuardContext {
	readonly runDir?: string;
	readonly protectedDataDirs?: readonly string[];
	readonly isolationVerified?: boolean;
	readonly interactive?: boolean;
	readonly projectRoot?: string | null;
	readonly cwd?: string;
}

export interface RunDirGuardDecision {
	readonly action: "ask" | "deny";
	readonly category: RunDirGuardCategory;
	readonly reason: string;
}

export interface RunDirApplyDeps {
	readonly agentDir: string;
	readonly audit: PermissionAuditLog;
	readonly sessionAllowed: Set<string>;
	readonly confirm?: PermissionConfirm;
	readonly interactive?: () => boolean;
	readonly runDirContext?: () => RunDirGuardContext | undefined;
}

const WRITE_TOOLS = new Set(
	"write edit notebook_edit patch apply_patch multi_edit write_file edit_file create_file append_file delete_file remove_file rename_file move_file unlink str_replace_editor".split(
		" ",
	),
);
const EXEC_TOOL_RE =
	/^(?:bash|shell|exec|powershell|run_command|direct_job|submit_job|compute_run|run_script|run_code|codemode|terminal|pty)$|(?:^|[_:-])(?:bash|shell|exec|powershell|command|direct_job|submit_job|run_code|codemode|terminal|pty|spawn)(?:$|[_:-])/iu;
const PATH_KEYS =
	"path filePath file_path targetPath target_path notebookPath notebook_path destination dest source src oldPath old_path newPath new_path from to".split(
		" ",
	);
const NESTED_PATH_CONTAINERS = ["paths", "files", "edits"] as const;

const deny = (category: RunDirGuardCategory, reason: string): RunDirGuardDecision => ({
	action: "deny",
	category,
	reason,
});

function safeToolTargetPath(raw: string, base: string | undefined): string | null {
	try {
		return toolTargetPath(raw, base);
	} catch {
		return null;
	}
}

function resolveBase(context: RunDirGuardContext | undefined): string | undefined {
	for (const candidate of [context?.cwd, context?.projectRoot]) {
		const trimmed = typeof candidate === "string" ? candidate.trim() : "";
		if (trimmed && isAbsolute(trimmed)) return trimmed;
	}
	return undefined;
}

function canonicalizeTargetSync(targetPath: string): string | undefined {
	let cursor = resolve(targetPath);
	const suffix: string[] = [];
	const real = typeof realpathSync.native === "function" ? realpathSync.native : realpathSync;
	for (;;) {
		try {
			return resolve(real(cursor), ...suffix);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
			try {
				lstatSync(cursor);
				return undefined;
			} catch (missing) {
				if ((missing as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
			}
			const parent = dirname(cursor);
			if (parent === cursor) return undefined;
			suffix.unshift(basename(cursor));
			cursor = parent;
		}
	}
}

function isInsideRoot(root: string, target: string): boolean {
	const fold = process.platform === "win32" || process.platform === "darwin";
	const a = fold ? root.normalize("NFC").toLowerCase() : root;
	const b = fold ? target.normalize("NFC").toLowerCase() : target;
	const rel = relative(a, b);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function resolveProtectedDirs(
	dirs: readonly string[] | undefined,
	base: string | undefined,
): string[] | null {
	if (!Array.isArray(dirs) || dirs.length === 0) return [];
	const canonical: string[] = [];
	for (const raw of dirs) {
		if (typeof raw !== "string" || !raw.trim()) continue;
		const resolved = safeToolTargetPath(raw.trim(), base);
		const real = resolved ? canonicalizeTargetSync(resolved) : undefined;
		if (!real) return null;
		canonical.push(real);
	}
	return canonical;
}

function extractWritePaths(input: Record<string, unknown>): { ok: true; paths: string[] } | { ok: false } {
	const paths: string[] = [];
	const collectFromRecord = (rec: Record<string, unknown>): boolean => {
		for (const key of PATH_KEYS) {
			if (!Object.hasOwn(rec, key)) continue;
			const value = rec[key];
			if (value === undefined || value === null) continue;
			if (typeof value !== "string" || !value.trim()) return false;
			paths.push(value.trim());
		}
		return true;
	};
	if (!collectFromRecord(input)) return { ok: false };
	for (const containerKey of NESTED_PATH_CONTAINERS) {
		const container = input[containerKey];
		if (!Array.isArray(container)) continue;
		for (const item of container) {
			if (typeof item === "string") {
				if (!item.trim()) return { ok: false };
				paths.push(item.trim());
			} else if (item && typeof item === "object" && !Array.isArray(item)) {
				if (!collectFromRecord(item as Record<string, unknown>)) return { ok: false };
			}
		}
	}
	return { ok: true, paths };
}

function checkWriteTarget(
	toolName: string,
	rawPath: string,
	base: string,
	canonicalRunDir: string | undefined,
	protectedDirs: readonly string[],
): RunDirGuardDecision | undefined {
	const resolved = safeToolTargetPath(rawPath, base);
	const target = resolved ? canonicalizeTargetSync(resolved) : undefined;
	const fallbackCat: RunDirGuardCategory = canonicalRunDir ? "outside-run-dir" : "protected-data-dir";
	if (!target)
		return deny(
			fallbackCat,
			`Blocked by L1 run-dir guard: ${toolName} target "${rawPath}" cannot be safely resolved inside DRONE_RUN_DIR.`,
		);
	if (protectedDirs.some((dir) => isInsideRoot(dir, target))) {
		return deny(
			"protected-data-dir",
			`Blocked by L1 run-dir guard: ${toolName} target "${rawPath}" hits protected read-only data directory.`,
		);
	}
	if (canonicalRunDir && !isInsideRoot(canonicalRunDir, target)) {
		return deny(
			"outside-run-dir",
			`Blocked by L1 run-dir guard: ${toolName} target "${rawPath}" resolves outside DRONE_RUN_DIR.`,
		);
	}
	try {
		if (lstatSync(target).nlink > 1) {
			return deny(
				fallbackCat,
				`Blocked by L1 run-dir guard: ${toolName} target "${rawPath}" is a hardlinked file.`,
			);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			return deny(fallbackCat, `Blocked by L1 run-dir guard: cannot inspect target "${rawPath}".`);
		}
	}
	return undefined;
}

function checkWriteAgainstRunDir(
	toolName: string,
	input: Record<string, unknown>,
	context: RunDirGuardContext,
	canonicalRunDir: string | undefined,
	hasRunDir: boolean,
	base: string | undefined,
): RunDirGuardDecision | undefined {
	const fallbackCat: RunDirGuardCategory = hasRunDir ? "outside-run-dir" : "protected-data-dir";
	if ((hasRunDir && !canonicalRunDir) || !base) {
		return deny(fallbackCat, `Blocked by L1 run-dir guard: cannot resolve runDir boundary for ${toolName}.`);
	}
	const extracted = extractWritePaths(input);
	if (!extracted.ok || extracted.paths.length === 0) {
		return deny(
			fallbackCat,
			`Blocked by L1 run-dir guard: ${toolName} missing explicit target path inside DRONE_RUN_DIR.`,
		);
	}
	const protectedDirs = resolveProtectedDirs(context.protectedDataDirs, base);
	if (protectedDirs === null) {
		return deny(
			"protected-data-dir",
			`Blocked by L1 run-dir guard: protectedDataDirs could not be verified for ${toolName}.`,
		);
	}
	for (const rawPath of extracted.paths) {
		const blocked = checkWriteTarget(toolName, rawPath, base, canonicalRunDir, protectedDirs);
		if (blocked) return blocked;
	}
	return undefined;
}

function hasProtectedDirs(context: RunDirGuardContext | undefined): boolean {
	return (
		Array.isArray(context?.protectedDataDirs) &&
		context.protectedDataDirs.some((dir) => typeof dir === "string" && dir.trim().length > 0)
	);
}

/** Mode-independent L1 run-dir path & bash isolation gate (runs even in `fullAccess`). */
export function guardRunDirToolCall(
	event: { toolName: string; input?: unknown },
	context: RunDirGuardContext | undefined,
): RunDirGuardDecision | undefined {
	const rawRunDir = context?.runDir?.trim();
	const hasProtected = hasProtectedDirs(context);
	if (!rawRunDir && !hasProtected) return undefined;
	const normalizedTool = event.toolName.trim().toLowerCase();
	if (!normalizedTool) return undefined;
	const base = resolveBase(context);
	const resolvedRunDir = rawRunDir ? safeToolTargetPath(rawRunDir, base) : null;
	const canonicalRunDir = resolvedRunDir ? canonicalizeTargetSync(resolvedRunDir) : undefined;
	const input =
		event.input && typeof event.input === "object" ? (event.input as Record<string, unknown>) : {};

	if (WRITE_TOOLS.has(normalizedTool)) {
		return checkWriteAgainstRunDir(
			event.toolName,
			input,
			context ?? {},
			canonicalRunDir,
			Boolean(rawRunDir),
			base,
		);
	}
	if (EXEC_TOOL_RE.test(normalizedTool) && context?.isolationVerified !== true) {
		const action = context?.interactive === true ? "ask" : "deny";
		const reason =
			action === "ask"
				? `Unverified bash isolation: ${event.toolName} requires explicit human approval because run-dir / protectedDataDirs are configured without verified OS/container read-only mount isolation.`
				: `Blocked by L1 run-dir guard (fail-closed, unverified isolation): ${event.toolName} is denied in unattended run-dir sessions when isolationVerified !== true.`;
		return { action, category: "unverified-bash-isolation", reason };
	}
	return undefined;
}

export function readCtxRunDirContext(ctx: unknown): RunDirGuardContext | undefined {
	if (!ctx || typeof ctx !== "object") return undefined;
	const raw = (ctx as Record<string, unknown>)[RUN_DIR_CONTEXT_PROP];
	return raw && typeof raw === "object" ? (raw as RunDirGuardContext) : undefined;
}

export async function applyRunDirGuard(
	event: ToolCallEvent,
	ctx: ExtensionContext,
	deps: RunDirApplyDeps,
	projectRoot: string | null,
): Promise<{ block: boolean; reason: string } | undefined> {
	const runDirCtx = deps.runDirContext?.() ?? readCtxRunDirContext(ctx);
	if (!runDirCtx || (!runDirCtx.runDir?.trim() && !hasProtectedDirs(runDirCtx))) return undefined;
	const depsInteractive = deps.interactive?.();
	const interactive =
		depsInteractive === false || runDirCtx.interactive === false
			? false
			: runDirCtx.interactive === true || depsInteractive === true;
	const decision = guardRunDirToolCall(event, {
		...runDirCtx,
		interactive,
		projectRoot: runDirCtx.projectRoot ?? projectRoot,
		cwd: runDirCtx.cwd ?? ctx.cwd,
	});
	if (!decision) return undefined;
	const input = (event.input ?? {}) as Record<string, unknown>;
	deps.audit.record({
		t: new Date().toISOString(),
		sessionId: ctx.sessionManager?.getSessionId(),
		tool: event.toolName,
		action: decision.action,
		text: `[run-dir:${decision.category}] ${matchTextFor(event.toolName, input) ?? JSON.stringify(input)}`.slice(
			0,
			500,
		),
		cwd: ctx.cwd,
	});
	if (decision.action === "deny") return { block: true, reason: decision.reason };
	const title = `[Run-Dir Unverified Isolation] ${suggestPattern(event.toolName, input)}`;
	const meta: PermissionRequestMeta = { kind: "command", explicit: true, sessionOnly: true };
	let allowed = false;
	try {
		allowed = deps.confirm
			? await deps.confirm(title, decision.reason, meta)
			: await confirmViaUi(ctx, title, decision.reason, meta, {
					agentDir: deps.agentDir,
					projectRoot,
					sessionAllowed: deps.sessionAllowed,
				});
	} catch {
		allowed = false;
	}
	return allowed ? undefined : { block: true, reason: decision.reason };
}
