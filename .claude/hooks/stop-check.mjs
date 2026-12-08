#!/usr/bin/env node
/**
 * Dual-engine Stop hook (Claude Code `.claude/settings.json` + Antigravity `.agents/hooks.json`):
 * runs the bloat gate, Biome check, structure ratchet, and affected workspace typechecks once.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
	canonicalizeNearest,
	emitDecision,
	readStdinPayload,
	resolveWorktreeContext,
	tryResolveGitContext,
} from "./modern-web-guidance-support.mjs";

const REPO_FALLBACK = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function isSameOrAncestor(parentDir, childDir) {
	let parentNorm = canonicalizeNearest(parentDir);
	let childNorm = canonicalizeNearest(childDir);
	if (process.platform === "win32") {
		parentNorm = parentNorm.toLowerCase();
		childNorm = childNorm.toLowerCase();
	}
	const rel = relative(parentNorm, childNorm);
	return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

const { values } = parseArgs({
	strict: false,
	options: { engine: { type: "string" } },
});
const payload = readStdinPayload();
const engine = typeof values.engine === "string" ? values.engine : payload.hookEventName ? "agy" : "claude";

if (
	payload.stop_hook_active ||
	payload.continuationActive ||
	payload.error ||
	(payload.terminationReason && payload.terminationReason !== "NO_TOOL_CALL")
) {
	emitDecision(engine, "Stop", { block: false });
	process.exit(0);
}

const rawCwd = typeof payload.cwd === "string" ? payload.cwd.trim() : "";
const claudeProjectDir = (process.env.CLAUDE_PROJECT_DIR ?? "").trim();
const allowFallback =
	!rawCwd ||
	isSameOrAncestor(rawCwd, REPO_FALLBACK) ||
	(claudeProjectDir.length > 0 && isSameOrAncestor(rawCwd, claudeProjectDir));
const { root, headSha } = allowFallback
	? resolveWorktreeContext(rawCwd, REPO_FALLBACK)
	: (tryResolveGitContext(rawCwd) ?? { root: canonicalizeNearest(rawCwd), headSha: "unknown" });
if (
	headSha === "unknown" ||
	!existsSync(resolve(root, "scripts/check-bloat.mjs")) ||
	!existsSync(resolve(root, "scripts/check-structure.mjs"))
) {
	emitDecision(engine, "Stop", { block: false });
	process.exit(0);
}
process.chdir(root);

// Run before the source filter: a docs-only change can exceed the bloat budget.
const bloat = spawnSync(process.execPath, ["scripts/check-bloat.mjs"], { encoding: "utf8" });
if (bloat.status !== 0) {
	emitDecision(engine, "Stop", {
		block: true,
		reason: `Stop check failed; fix before finishing:\n\n${bloat.error ?? bloat.stdout + bloat.stderr}`,
	});
	process.exit(0);
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).split("\0").slice(0, -1);
const changed = [
	...new Set([
		...git("diff", "--name-only", "-z", "HEAD"),
		...git("ls-files", "--others", "--exclude-standard", "-z"),
	]),
].filter((file) => /\.(?:[cm]?[jt]sx?|json|css)$/.test(file) && existsSync(file));
if (changed.length === 0) {
	emitDecision(engine, "Stop", { block: false });
	process.exit(0);
}

const hasTypecheckScript = (name) => {
	const pkgPath = `packages/${name}/package.json`;
	if (!existsSync(pkgPath)) return false;
	try {
		return Boolean(JSON.parse(readFileSync(pkgPath, "utf8")).scripts?.typecheck);
	} catch {
		return false;
	}
};
const workspaces = [
	...new Set(changed.map((file) => file.match(/^packages\/([^/]+)\//)?.[1]).filter(Boolean)),
].filter(hasTypecheckScript);
const steps = [
	["npx", ["biome", "check", "--no-errors-on-unmatched", ...changed], true],
	[process.execPath, ["scripts/check-structure.mjs"], false],
	...workspaces.map((name) => ["npm", ["run", "typecheck", "-w", `packages/${name}`], true]),
];
const failures = [];
for (const [command, args, needsShell] of steps) {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		shell: needsShell && process.platform === "win32",
	});
	if (result.status !== 0) {
		const output = result.error ? String(result.error) : `${result.stdout ?? ""}${result.stderr ?? ""}`;
		failures.push(`$ ${command} ${args.join(" ")}\n${output}`.slice(-4000));
	}
}
if (failures.length > 0) {
	emitDecision(engine, "Stop", {
		block: true,
		reason: `Stop check failed; fix before finishing:\n\n${failures.join("\n\n")}`,
	});
	process.exit(0);
}
emitDecision(engine, "Stop", { block: false });
