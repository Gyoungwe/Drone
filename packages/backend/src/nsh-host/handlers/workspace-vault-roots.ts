import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { foldPath } from "@gyoungwe/drone-contracts/permissions";
import { droneDir } from "../../storage/drone-dir";
import { type NshHostContext, NshHostError } from "../types";
import { isProtectedRoot, publicPath, resolveCanonicalPath, trustedPersistedProjectRoots } from "./workspace";
import {
	hasUnsafeControlChars,
	matchesCanonicalOrDarwinAlias,
	normalizeWorkspacePathInput,
	pickUniqueActiveWorkspaceRoot,
} from "./workspace-path-resolve";

const MAX_VAULT_REGISTRY_BYTES = 1024 * 1024;

function isPlainDir(dir: string): boolean {
	const info = lstatSync(dir, { throwIfNoEntry: false });
	return Boolean(info && !info.isSymbolicLink() && info.isDirectory());
}

async function readSavedVaultPaths(agentDir: string, defaultCwd: string): Promise<string[]> {
	const dir = droneDir(agentDir);
	const nshDir = join(dir, "nsh");
	if (!isPlainDir(dir) || !isPlainDir(nshDir)) return [];
	const fileName = `vaults-${createHash("sha256").update(defaultCwd).digest("hex")}.json`;
	const filePath = join(nshDir, fileName);
	const info = lstatSync(filePath, { throwIfNoEntry: false });
	if (!info || info.isSymbolicLink() || !info.isFile() || info.size > MAX_VAULT_REGISTRY_BYTES) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const out: string[] = [];
	for (const row of parsed) {
		if (!row || typeof row !== "object" || Array.isArray(row)) continue;
		const path = (row as { path?: unknown }).path;
		if (typeof path === "string" && path.trim()) out.push(path);
	}
	return out;
}

async function readBoundVaultPath(ctx: NshHostContext): Promise<string | undefined> {
	try {
		const binding = await ctx.backend.knowledgeRead?.query("binding", {}, ctx.defaultCwd);
		if (binding && typeof binding === "object" && "vault" in binding && typeof binding.vault === "string") {
			return binding.vault;
		}
	} catch {
		// Ignore unavailable knowledge reader on read-only fallback.
	}
	return undefined;
}

/**
 * Returns validated, canonical Knowledge Vault roots for READ-ONLY workspace preview fallback.
 * Never use this list for write/diff paths.
 */
export async function trustedReadOnlyVaultRoots(ctx: NshHostContext): Promise<string[]> {
	const candidates = await readSavedVaultPaths(ctx.agentDir, ctx.defaultCwd);
	const bound = await readBoundVaultPath(ctx);
	if (bound) candidates.push(bound);
	if (candidates.length === 0) return [];

	const allowed: string[] = [];
	const seen = new Set<string>();
	for (const raw of candidates) {
		if (typeof raw !== "string" || !raw.trim() || hasUnsafeControlChars(raw) || !isAbsolute(raw)) continue;
		const normalized = resolve(raw);
		const info = lstatSync(normalized, { throwIfNoEntry: false });
		if (!info || info.isSymbolicLink() || !info.isDirectory()) continue;
		let real: string;
		try {
			real = realpathSync(normalized);
		} catch {
			continue;
		}
		if (!matchesCanonicalOrDarwinAlias(normalized, real, foldPath) || isProtectedRoot(real)) continue;
		const safe = await publicPath(ctx, real, true).catch(() => "");
		const key = safe ? foldPath(safe) : "";
		if (safe && !seen.has(key)) {
			seen.add(key);
			allowed.push(safe);
		}
	}
	return allowed;
}

function isWithinCanonicalRoot(candidate: string, root: string): boolean {
	const fCand = foldPath(candidate);
	const fRoot = foldPath(root);
	if (fCand === fRoot) return true;
	const prefix = fRoot.endsWith(sep) ? fRoot : `${fRoot}${sep}`;
	return fCand.startsWith(prefix);
}

/**
 * Resolves the canonical target AND its true owning trusted read-only root
 * (`workspaceRoots`, `trustedPersistedProjectRoots`, or `trustedReadOnlyVaultRoots`).
 * Enforces `matchesCanonicalOrDarwinAlias` on the raw unresolved path so intermediate
 * or external symlinks can never masquerade as direct children of a trusted root.
 */
export async function resolveTrustedReadOnlyOwningRoot(
	ctx: NshHostContext,
	rawPath: string,
	rawCwd?: string,
): Promise<{ readonly owningRoot: string; readonly canonicalTarget: string }> {
	const candidate = normalizeWorkspacePathInput(rawPath);
	let unresolvedAbs: string;
	if (isAbsolute(candidate)) {
		unresolvedAbs = resolve(candidate);
	} else {
		const baseCwd =
			typeof rawCwd === "string" && rawCwd.trim()
				? normalizeWorkspacePathInput(rawCwd)
				: pickUniqueActiveWorkspaceRoot(ctx.workspaceRoots);
		if (!baseCwd || !isAbsolute(baseCwd)) {
			throw new NshHostError("INVALID_PATH", "Relative path requires an absolute workspace root");
		}
		unresolvedAbs = resolve(baseCwd, candidate);
	}

	const canonicalTarget = await resolveCanonicalPath(unresolvedAbs);
	if (!matchesCanonicalOrDarwinAlias(unresolvedAbs, canonicalTarget, foldPath)) {
		throw new NshHostError("INVALID_PATH", "Symlink paths are not allowed for read-only asset access");
	}
	await publicPath(ctx, canonicalTarget);

	const activeRoots: string[] = [];
	for (const rawRoot of ctx.workspaceRoots) {
		if (!rawRoot || !existsSync(rawRoot)) continue;
		const realRoot = await realpath(rawRoot).catch(() => "");
		if (!realRoot) continue;
		const safe = await publicPath(ctx, realRoot, true).catch(() => "");
		if (safe) activeRoots.push(safe);
	}
	const [projectRoots, vaultRoots] = await Promise.all([
		trustedPersistedProjectRoots(ctx),
		trustedReadOnlyVaultRoots(ctx),
	]);
	const allRoots = [...activeRoots, ...projectRoots, ...vaultRoots];
	let bestRoot = "";
	for (const root of allRoots) {
		if (
			isWithinCanonicalRoot(canonicalTarget, root) &&
			foldPath(canonicalTarget) !== foldPath(root) &&
			root.length > bestRoot.length
		) {
			bestRoot = root;
		}
	}
	if (!bestRoot) {
		throw new NshHostError("PATH_OUTSIDE_WORKSPACE", `Path is outside allowed roots: ${rawPath}`);
	}
	return { owningRoot: bestRoot, canonicalTarget };
}
