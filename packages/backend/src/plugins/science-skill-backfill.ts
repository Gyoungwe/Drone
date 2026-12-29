import { lstatSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { atomicWriteFile } from "../atomic-write";
import { assertNoSymlinkAncestors, isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { makeComponentKey } from "./component-owners";
import { withManagedCredentialsNotice } from "./managed-env-hint";
import { PluginRegistryStore } from "./registry";
import { resolveSkillsProjectionRoot } from "./science-fetch";

export interface ScienceSkillBackfillResult {
	readonly scanned: number;
	readonly updated: readonly string[];
	readonly skippedUnsafe: readonly string[];
}

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const doneRevByAgent = new Map<string, number>();
const inflightByAgent = new Map<string, Promise<ScienceSkillBackfillResult>>();

function isInside(p: string, root: string): boolean {
	const rel = relative(root, p);
	return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

function realSafe(p: string): string | null {
	try {
		return realpathSync(p);
	} catch {
		return null;
	}
}

async function patchSkillMd(
	skillId: string,
	filePath: string,
	roots: readonly string[],
	allowSymlink: boolean,
	out: { updated: string[]; skippedUnsafe: string[] },
): Promise<boolean> {
	const st = lstatSync(filePath, { throwIfNoEntry: false });
	if (!st) return false;
	const realPath = st.isSymbolicLink() && !allowSymlink ? null : realSafe(filePath);
	const realSt = realPath ? lstatSync(realPath, { throwIfNoEntry: false }) : undefined;
	const okAncestors =
		allowSymlink ||
		(await assertNoSymlinkAncestors(filePath).then(
			() => true,
			() => false,
		));
	const isRegular = Boolean(
		realPath && realSt && !realSt.isSymbolicLink() && realSt.isFile() && realSt.nlink === 1,
	);
	if (!isRegular || !realPath || !realSt || !okAncestors || !roots.some((r) => isInside(realPath, r))) {
		out.skippedUnsafe.push(filePath);
		return false;
	}
	const buf = await readFile(realPath);
	const src = { relativePath: "SKILL.md", content: buf, sizeBytes: buf.byteLength, sha256: "" };
	const next = withManagedCredentialsNotice(skillId, src);
	if (next === src || next.content.equals(buf)) return true;
	await atomicWriteFile(realPath, next.content, { mode: realSt.mode & 0o777 || 0o600, mkdir: false });
	out.updated.push(realPath);
	return true;
}

/** Idempotently backfills host-managed credentials notices into installed enabled builtin science SKILL.md files. */
export async function backfillBuiltinScienceSkillNotices(
	agentDir: string,
): Promise<ScienceSkillBackfillResult> {
	const store = new PluginRegistryStore(agentDir);
	const reg = store.read();
	const realPlugins = realSafe(store.rootDir);
	const out = { updated: [] as string[], skippedUnsafe: [] as string[] };
	let scanned = 0;
	for (const rec of reg.plugins) {
		if (!rec.enabled || (rec.sourceKind !== "builtin_pack" && !rec.pluginKey.startsWith("builtin:")))
			continue;
		const disabled = new Set(rec.disabledSkillIds);
		const projRoot = resolveSkillsProjectionRoot(agentDir, rec.scope, rec.projectCwd);
		const projSt = lstatSync(projRoot, { throwIfNoEntry: false });
		const realProj = projSt && !projSt.isSymbolicLink() && projSt.isDirectory() ? realSafe(projRoot) : null;
		const projRoots = [realProj, realPlugins].filter((v): v is string => Boolean(v));
		for (const { id } of rec.manifest.skills) {
			if (disabled.has(id) || !SLUG_RE.test(id) || id.includes("..") || isPrototypeKey(id.toLowerCase()))
				continue;
			const revDir = join(store.rootDir, rec.installId, "revisions", rec.activeRevision, "skills");
			if (realPlugins && (await patchSkillMd(id, join(revDir, id, "SKILL.md"), [realPlugins], false, out)))
				scanned += 1;
			if (!reg.componentOwners[makeComponentKey("skill", id)]?.managedByDrone || !projRoots.length) continue;
			if (await patchSkillMd(id, join(projRoot, id, "SKILL.md"), projRoots, true, out)) scanned += 1;
		}
	}
	return { scanned, updated: out.updated, skippedUnsafe: out.skippedUnsafe };
}

/** Debounced per-`(agentDir, registry.revision)` backfill trigger for startup and `plugins.list`. */
export async function ensureBuiltinScienceSkillNoticesBackfilled(
	agentDir: string,
): Promise<ScienceSkillBackfillResult | undefined> {
	const key = resolve(agentDir);
	try {
		const rev = new PluginRegistryStore(agentDir).read().revision;
		if (doneRevByAgent.get(key) === rev) return undefined;
		const pending = inflightByAgent.get(key);
		if (pending) return await pending;
		const task = backfillBuiltinScienceSkillNotices(agentDir)
			.then((res) => {
				doneRevByAgent.set(key, rev);
				return res;
			})
			.finally(() => {
				if (inflightByAgent.get(key) === task) inflightByAgent.delete(key);
			});
		inflightByAgent.set(key, task);
		return await task;
	} catch {
		return undefined;
	}
}
