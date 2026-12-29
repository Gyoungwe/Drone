import { constants, lstatSync, realpathSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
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
const MAX_CACHED_AGENTS = 64;
const doneRevByAgent = new Map<string, number>();
const inflightByAgent = new Map<string, Promise<ScienceSkillBackfillResult>>();

function isSafeSlug(value: string): boolean {
	return (
		Boolean(value) && SLUG_RE.test(value) && !value.includes("..") && !isPrototypeKey(value.toLowerCase())
	);
}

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

async function hasNoSymlinkAncestors(p: string): Promise<boolean> {
	return assertNoSymlinkAncestors(p).then(
		() => true,
		() => false,
	);
}

async function resolveSafeDir(dirPath: string): Promise<string | null> {
	const st = lstatSync(dirPath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
	if (!(await hasNoSymlinkAncestors(dirPath))) return null;
	return realSafe(dirPath);
}

async function readRegularNoFollow(realPath: string): Promise<{
	readonly buf: Buffer;
	readonly mode: number;
	readonly dev: number;
	readonly ino: number;
} | null> {
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
	const fh = await open(realPath, flags).catch(() => null);
	if (!fh) return null;
	try {
		const st = await fh.stat();
		if (!st.isFile() || st.nlink !== 1) return null;
		const buf = await fh.readFile();
		return { buf, mode: st.mode & 0o777 || 0o600, dev: st.dev, ino: st.ino };
	} finally {
		await fh.close().catch(() => undefined);
	}
}

async function patchSkillMd(
	skillId: string,
	filePath: string,
	allowedTargets: ReadonlyArray<{ readonly exactPath: string; readonly root: string }>,
	allowSymlink: boolean,
	out: { updated: string[]; skippedUnsafe: string[] },
): Promise<boolean> {
	const st = lstatSync(filePath, { throwIfNoEntry: false });
	if (!st) return false;
	const realPath = st.isSymbolicLink() && !allowSymlink ? null : realSafe(filePath);
	const realSt = realPath ? lstatSync(realPath, { throwIfNoEntry: false }) : undefined;
	const okAncestors = allowSymlink
		? Boolean(realPath && (await hasNoSymlinkAncestors(realPath)))
		: await hasNoSymlinkAncestors(filePath);
	const isRegular = Boolean(
		realPath && realSt && !realSt.isSymbolicLink() && realSt.isFile() && realSt.nlink === 1,
	);
	const targetMatched = Boolean(
		realPath && allowedTargets.some((t) => realPath === t.exactPath && isInside(realPath, t.root)),
	);
	if (!isRegular || !realPath || !realSt || !okAncestors || !targetMatched) {
		out.skippedUnsafe.push(filePath);
		return false;
	}
	const opened = await readRegularNoFollow(realPath);
	if (!opened) {
		out.skippedUnsafe.push(filePath);
		return false;
	}
	const src = { relativePath: "SKILL.md", content: opened.buf, sizeBytes: opened.buf.byteLength, sha256: "" };
	const next = withManagedCredentialsNotice(skillId, src);
	if (next === src || next.content.equals(opened.buf)) return true;
	await atomicWriteFile(realPath, next.content, {
		mode: opened.mode,
		mkdir: false,
		beforeCommit: async () => {
			const cur = await lstat(realPath);
			if (
				cur.isSymbolicLink() ||
				!cur.isFile() ||
				cur.nlink !== 1 ||
				cur.dev !== opened.dev ||
				cur.ino !== opened.ino
			) {
				throw new Error("Unsafe concurrent modification during SKILL.md backfill");
			}
		},
	});
	out.updated.push(realPath);
	return true;
}

/** Idempotently backfills host-managed credentials notices into installed enabled builtin science SKILL.md files. */
export async function backfillBuiltinScienceSkillNotices(
	agentDir: string,
): Promise<ScienceSkillBackfillResult> {
	const store = new PluginRegistryStore(agentDir);
	const reg = store.read();
	const realPlugins = await resolveSafeDir(store.rootDir);
	const out = { updated: [] as string[], skippedUnsafe: [] as string[] };
	let scanned = 0;
	for (const rec of reg.plugins) {
		if (!rec.enabled || (rec.sourceKind !== "builtin_pack" && !rec.pluginKey.startsWith("builtin:")))
			continue;
		if (!isSafeSlug(rec.installId) || !isSafeSlug(rec.activeRevision)) continue;
		const disabled = new Set(rec.disabledSkillIds);
		const projRoot = resolveSkillsProjectionRoot(agentDir, rec.scope, rec.projectCwd);
		const projExists = Boolean(lstatSync(projRoot, { throwIfNoEntry: false }));
		const realProj = await resolveSafeDir(projRoot);
		for (const { id } of rec.manifest.skills) {
			if (disabled.has(id) || !isSafeSlug(id)) continue;
			const revSkillFile = join(
				store.rootDir,
				rec.installId,
				"revisions",
				rec.activeRevision,
				"skills",
				id,
				"SKILL.md",
			);
			const expectedRev = realPlugins
				? {
						exactPath: join(
							realPlugins,
							rec.installId,
							"revisions",
							rec.activeRevision,
							"skills",
							id,
							"SKILL.md",
						),
						root: realPlugins,
					}
				: null;
			if (expectedRev && (await patchSkillMd(id, revSkillFile, [expectedRev], false, out))) scanned += 1;
			if (!reg.componentOwners[makeComponentKey("skill", id)]?.managedByDrone) continue;
			const projSkillFile = join(projRoot, id, "SKILL.md");
			if (!realProj) {
				if (projExists && lstatSync(projSkillFile, { throwIfNoEntry: false }))
					out.skippedUnsafe.push(projSkillFile);
				continue;
			}
			const expectedProj = { exactPath: join(realProj, id, "SKILL.md"), root: realProj };
			const projTargets = expectedRev ? [expectedProj, expectedRev] : [expectedProj];
			if (await patchSkillMd(id, projSkillFile, projTargets, true, out)) scanned += 1;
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
				if (doneRevByAgent.size >= MAX_CACHED_AGENTS) doneRevByAgent.clear();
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
