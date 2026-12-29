import { constants, type FSWatcher, lstatSync, realpathSync, watch } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import type {
	ResearchLedgerExportBundleResult,
	ResearchLedgerSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { atomicWriteFile } from "../../atomic-write";
import { subscribeResearchLedgerUpdated } from "../../extensions/host-bus-handlers";
import { foldProjectPath } from "../../project/project-path";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import { assertAllowedAttachmentLocation } from "./conversation-file-guards";
import {
	asRecord,
	assertPlainRecord,
	createResearchLedgerActionHandlers,
	emitLedgerUpdated,
	enrichLedgerSnapshot,
	ownProp,
} from "./research-ledger-actions";
import { buildDiscoveryBundleZip } from "./research-ledger-bundle";
import { createResearchLedgerExtractHandlers } from "./research-ledger-extract";
import { isInsideDir } from "./research-plans";
import { resolveShellVersion } from "./updates-env";
import { assertPathWithinRoots, publicPath } from "./workspace";

const LEDGER_SEGMENTS = [".pi", "drone", "inquiry", "research-ledger.json"] as const;
const MAX_LEDGER_BYTES = 4 * 1024 * 1024;
const WATCH_DEBOUNCE_MS = 180;
const VALID_VERDICTS = new Set(["signal_detected", "no_signal_detected", "not_tested"]);

function allowedWorkspaceRoots(ctx: NshHostContext): string[] {
	return [ctx.defaultCwd, ...ctx.workspaceRoots].filter((p): p is string => Boolean(p?.trim()));
}

function validateSnapshot(raw: unknown): ResearchLedgerSnapshot | null {
	const rec = asRecord(raw);
	if (rec?.schemaVersion !== 1 && rec?.schemaVersion !== 2) return null;
	if (typeof rec.projectDir !== "string" || !rec.projectDir.trim()) return null;
	if (typeof rec.currentVerdict !== "string" || !VALID_VERDICTS.has(rec.currentVerdict)) return null;
	if (!Array.isArray(rec.hypotheses) || !Array.isArray(rec.findings) || !Array.isArray(rec.nullChecks)) {
		return null;
	}
	const meta = asRecord(rec.auditMeta);
	if (!meta || typeof meta.createdAt !== "string" || typeof meta.updatedAt !== "string") return null;
	return rec as unknown as ResearchLedgerSnapshot;
}

async function resolveSafeProjectDir(ctx: NshHostContext, rawProjectDir: unknown): Promise<string> {
	if (typeof rawProjectDir !== "string" || !rawProjectDir.trim() || hasControlChar(rawProjectDir)) {
		throw new NshHostError("INVALID_ARGUMENT", "projectDir must be a non-empty absolute path");
	}
	const trimmed = rawProjectDir.trim();
	if (!isAbsolute(trimmed)) {
		throw new NshHostError("INVALID_ARGUMENT", "projectDir must be an absolute path");
	}
	const rawResolved = resolve(trimmed);
	const rawStat = await lstat(rawResolved).catch(() => null);
	if (!rawStat || rawStat.isSymbolicLink() || !rawStat.isDirectory()) {
		throw new NshHostError("INVALID_PATH", "projectDir must be an existing non-symlink directory");
	}
	const checked = await assertPathWithinRoots(rawResolved, allowedWorkspaceRoots(ctx));
	await publicPath(ctx, checked);
	const realDir = await realpath(rawResolved);
	await publicPath(ctx, realDir);
	return realDir;
}

async function readHandleBoundedUtf8(
	handle: Awaited<ReturnType<typeof open>>,
	maxBytes: number,
): Promise<string | null> {
	const chunks: Buffer[] = [];
	let total = 0;
	for (;;) {
		const chunk = Buffer.alloc(Math.min(64 * 1024, maxBytes - total + 1));
		const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
		if (bytesRead <= 0) break;
		total += bytesRead;
		if (total > maxBytes) return null;
		chunks.push(chunk.subarray(0, bytesRead));
	}
	return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Safely read `<projectDir>/.pi/drone/inquiry/research-ledger.json` without following symlinks.
 * Returns `null` when absent or malformed.
 */
export async function readProjectResearchLedger(
	realProjectDir: string,
	extensionRoots?: readonly string[],
): Promise<ResearchLedgerSnapshot | null> {
	let cursor = realProjectDir;
	for (const seg of LEDGER_SEGMENTS) {
		cursor = join(cursor, seg);
		const info = await lstat(cursor).catch(() => null);
		if (!info || info.isSymbolicLink()) return null;
	}
	const realFile = await realpath(cursor).catch(() => null);
	if (!realFile || !isInsideDir(realProjectDir, realFile)) return null;
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	let handle: Awaited<ReturnType<typeof open>> | null = null;
	try {
		handle = await open(realFile, flags);
		const st = await handle.stat();
		if (!st.isFile() || st.size > MAX_LEDGER_BYTES) return null;
		const text = await readHandleBoundedUtf8(handle, MAX_LEDGER_BYTES);
		if (text === null) return null;
		const parsed = JSON.parse(text) as unknown;
		const validated = validateSnapshot(parsed);
		if (!validated) return null;
		return await enrichLedgerSnapshot(realProjectDir, validated, extensionRoots);
	} catch {
		return null;
	} finally {
		await handle?.close();
	}
}

function formatBundleTimestamp(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

function projectSlugOf(projectDir: string): string {
	const raw = basename(projectDir)
		.toLowerCase()
		.replaceAll(/[^a-z0-9_-]+/g, "-")
		.replaceAll(/^-+|-+$/g, "");
	return raw.slice(0, 40) || "project";
}

async function assertNoSymlinkSegmentsFromRoot(baseDir: string, candidate: string): Promise<void> {
	const rel = relative(baseDir, candidate);
	if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		throw new NshHostError("INVALID_PATH", "Export target must be a file inside workspace root");
	}
	const segments = rel.split(sep).filter(Boolean);
	let cursor = baseDir;
	for (let i = 0; i < segments.length; i += 1) {
		const seg = segments[i];
		if (!seg) continue;
		cursor = join(cursor, seg);
		const info = await lstat(cursor).catch((err: NodeJS.ErrnoException) => {
			if (err.code === "ENOENT") return null;
			throw err;
		});
		if (!info) break;
		if (info.isSymbolicLink()) {
			throw new NshHostError("INVALID_PATH", "Export path cannot traverse or target a symbolic link");
		}
		if (i === segments.length - 1 && info.isDirectory()) {
			throw new NshHostError("INVALID_PATH", "Export target cannot be a directory");
		}
	}
}

function rebaseOntoCanonicalRoot(
	realRoot: string,
	candidate: string,
): { readonly root: string; readonly candidate: string } | null {
	const foldedRoot = foldProjectPath(realRoot);
	let current = resolve(candidate);
	const tail: string[] = [];
	let shallowestTail: string[] | null = null;
	for (;;) {
		if (lstatSync(current, { throwIfNoEntry: false })) {
			try {
				if (foldProjectPath(realpathSync.native(current)) === foldedRoot) {
					shallowestTail = [...tail];
				}
			} catch {
				// Dangling symlink or inaccessible intermediate path; keep walking up to check ancestors.
			}
		}
		const parent = dirname(current);
		if (parent === current) break;
		const segment = current.slice(parent.length).replace(/^[\\/]+/, "");
		if (segment) tail.unshift(segment);
		current = parent;
	}
	if (!shallowestTail || shallowestTail.length === 0) return null;
	return { root: realRoot, candidate: join(realRoot, ...shallowestTail) };
}

async function findContainingRoot(
	realProjectDir: string,
	roots: readonly string[],
	candidate: string,
): Promise<{ readonly root: string; readonly candidate: string } | null> {
	const rawRoots = [realProjectDir, ...roots.map((r) => resolve(r))];
	const seenRealRoots = new Set<string>();
	for (const root of rawRoots) {
		let realRoot: string;
		try {
			realRoot = realpathSync.native(root);
		} catch {
			continue;
		}
		const key = foldProjectPath(realRoot);
		if (seenRealRoots.has(key)) continue;
		seenRealRoots.add(key);
		const rebased = rebaseOntoCanonicalRoot(realRoot, candidate);
		if (rebased) return rebased;
	}
	return null;
}

async function resolveSafeExportZipPath(
	ctx: NshHostContext,
	realProjectDir: string,
	rawOutputPath: unknown,
): Promise<{ readonly zipPath: string; readonly beforeCommit: () => Promise<void> }> {
	const defaultPath = join(
		realProjectDir,
		"exports",
		`discovery-bundle-${projectSlugOf(realProjectDir)}-${formatBundleTimestamp(new Date())}.zip`,
	);
	let candidate = defaultPath;
	if (rawOutputPath !== undefined && rawOutputPath !== null && rawOutputPath !== "") {
		if (typeof rawOutputPath !== "string" || hasControlChar(rawOutputPath)) {
			throw new NshHostError("INVALID_ARGUMENT", "outputPath must be a valid path");
		}
		const trimmed = rawOutputPath.trim();
		candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(realProjectDir, trimmed);
	}
	const roots = allowedWorkspaceRoots(ctx);
	const matched = await findContainingRoot(realProjectDir, roots, candidate);
	if (!matched) {
		throw new NshHostError("PATH_OUTSIDE_WORKSPACE", `Export path is outside workspace roots: ${candidate}`);
	}
	const { root: baseRoot, candidate: effectiveCandidate } = matched;
	await assertNoSymlinkSegmentsFromRoot(baseRoot, effectiveCandidate);
	const checked = await assertPathWithinRoots(effectiveCandidate, roots);
	await publicPath(ctx, checked);
	assertAllowedAttachmentLocation(checked);

	const parentDir = dirname(checked);
	await mkdir(parentDir, { recursive: true });
	const realParent = await realpath(parentDir);
	await assertPathWithinRoots(realParent, roots);
	await publicPath(ctx, realParent);
	assertAllowedAttachmentLocation(realParent);
	const zipPath = join(realParent, basename(checked));

	const beforeCommit = async () => {
		await assertNoSymlinkSegmentsFromRoot(baseRoot, effectiveCandidate);
		const verified = await assertPathWithinRoots(zipPath, roots);
		await publicPath(ctx, verified);
		assertAllowedAttachmentLocation(verified);
	};
	return { zipPath, beforeCommit };
}

function createLedgerWatcherPool(ctx: NshHostContext) {
	const watchers = new Map<string, { watcher: FSWatcher; timer: ReturnType<typeof setTimeout> | null }>();
	const stopAll = () => {
		for (const entry of watchers.values()) {
			if (entry.timer) clearTimeout(entry.timer);
			try {
				entry.watcher.close();
			} catch {
				// Ignore already-closed watchers.
			}
		}
		watchers.clear();
	};
	ctx.onClose?.(stopAll);

	return (realProjectDir: string) => {
		if (watchers.has(realProjectDir)) return;
		const inquiryDir = join(realProjectDir, ".pi", "drone", "inquiry");
		try {
			const watcher = watch(inquiryDir, (_ev, filename) => {
				if (filename && String(filename) !== "research-ledger.json") return;
				const rec = watchers.get(realProjectDir);
				if (!rec) return;
				if (rec.timer) clearTimeout(rec.timer);
				rec.timer = setTimeout(() => {
					rec.timer = null;
					void readProjectResearchLedger(realProjectDir, ctx.extensionRoots)
						.then((snapshot) => {
							emitLedgerUpdated(ctx, realProjectDir, snapshot);
						})
						.catch(() => undefined);
				}, WATCH_DEBOUNCE_MS);
				rec.timer.unref?.();
			});
			watcher.on("error", () => {
				const rec = watchers.get(realProjectDir);
				if (rec?.timer) clearTimeout(rec.timer);
				watchers.delete(realProjectDir);
				try {
					watcher.close();
				} catch {
					// Ignore close error.
				}
			});
			watcher.unref?.();
			watchers.set(realProjectDir, { watcher, timer: null });
		} catch {
			// Directory may not exist yet; cold-start bus bridge will re-arm on first write.
		}
	};
}

export function createResearchLedgerHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const ensureWatch = createLedgerWatcherPool(ctx);
	const unsubBus = subscribeResearchLedgerUpdated((rawProjectDir) => {
		void resolveSafeProjectDir(ctx, rawProjectDir)
			.then(async (realProjectDir) => {
				ensureWatch(realProjectDir);
				const snapshot = await readProjectResearchLedger(realProjectDir, ctx.extensionRoots);
				emitLedgerUpdated(ctx, realProjectDir, snapshot);
			})
			.catch(() => undefined);
	});
	ctx.onClose?.(unsubBus);
	const actionDeps = { resolveSafeProjectDir, ensureWatch };

	return {
		"researchLedger.get": async (raw?: unknown): Promise<ResearchLedgerSnapshot | null> => {
			const projectDir =
				typeof raw === "string"
					? raw
					: ownProp(assertPlainRecord(raw, "researchLedger.get params"), "projectDir");
			const realProjectDir = await resolveSafeProjectDir(ctx, projectDir);
			ensureWatch(realProjectDir);
			return readProjectResearchLedger(realProjectDir, ctx.extensionRoots);
		},
		"researchLedger.exportBundle": async (raw?: unknown): Promise<ResearchLedgerExportBundleResult> => {
			const rec = assertPlainRecord(raw, "exportBundle params");
			const realProjectDir = await resolveSafeProjectDir(ctx, ownProp(rec, "projectDir"));
			const snapshot = await readProjectResearchLedger(realProjectDir, ctx.extensionRoots);
			if (!snapshot) {
				throw new NshHostError("NOT_FOUND", "No research-ledger.json found in projectDir");
			}
			const { zipPath, beforeCommit } = await resolveSafeExportZipPath(
				ctx,
				realProjectDir,
				ownProp(rec, "outputPath"),
			);
			const built = await buildDiscoveryBundleZip({
				realProjectDir,
				snapshot,
				includeScripts: ownProp(rec, "includeScripts") !== false,
				includeFigures: ownProp(rec, "includeFigures") !== false,
				droneVersion: resolveShellVersion({}, process.env),
			});
			await atomicWriteFile(zipPath, built.zipBuffer, { mode: 0o600, beforeCommit });
			return {
				zipPath,
				sha256: built.sha256,
				bytes: built.bytes,
				fileCount: built.fileCount,
				skippedFiles: built.skippedFiles,
				redactedCount: built.redactedCount,
			};
		},
		...createResearchLedgerActionHandlers(ctx, actionDeps),
		...createResearchLedgerExtractHandlers(ctx, actionDeps),
	};
}
