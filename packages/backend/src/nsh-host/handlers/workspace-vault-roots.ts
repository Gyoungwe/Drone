import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { foldPath } from "@gyoungwe/drone-contracts/permissions";
import { droneDir } from "../../storage/drone-dir";
import type { NshHostContext } from "../types";
import { isProtectedRoot, publicPath } from "./workspace";
import { hasUnsafeControlChars, matchesCanonicalOrDarwinAlias } from "./workspace-path-resolve";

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
