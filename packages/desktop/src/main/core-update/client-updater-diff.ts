import { randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { extractTarGzSafe, normalizeSafeRelativePath } from "./tar-extract";
import {
	type ActiveCoreState,
	CORE_SLOTS_DIR_NAME,
	type CoreUpdateAsset,
	type CoreUpdateDeltaAsset,
	type CoreUpdateLayers,
	type CoreUpdateManifest,
	MANIFEST_FILENAME,
	MANIFEST_SIG_FILENAME,
} from "./types";
import {
	computeSha256Hex,
	type StageCoreTarballResult,
	type VerifyManifestOptions,
	verifySignedManifest,
	verifySlotFiles,
} from "./verifier";

const SHA256_RE = /^[0-9a-f]{64}$/;
const SAFE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const SLOT_META = new Set<string>([MANIFEST_FILENAME, MANIFEST_SIG_FILENAME]);

export type DeltaAssetMeta = CoreUpdateDeltaAsset;
export type LayersMeta = CoreUpdateLayers;

export interface DiffDownloadPlan extends CoreUpdateAsset {
	readonly tier: "delta" | "app-layer";
	readonly prevSlotDir: string;
}

export interface IncrementalStageDeps {
	readonly baseDir: string;
	readonly maxTarballBytes: number;
	readonly verified: {
		readonly activeState: ActiveCoreState;
		readonly rawManifestBytes: Uint8Array;
		readonly sigBase64: string;
		readonly manifest: CoreUpdateManifest;
		readonly verifyOptions: VerifyManifestOptions;
		readonly resolveAssetUrl: (filename: string) => string | null;
	};
	readonly download: (url: string, label: string, expectedSize: number) => Promise<Uint8Array>;
	readonly onLog?: (level: "info" | "warn" | "error", message: string, details?: unknown) => void;
}

const isSha = (v: unknown): v is string => typeof v === "string" && SHA256_RE.test(v);
const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isSafeName = (v: unknown): v is string => typeof v === "string" && SAFE_NAME_RE.test(v);
const isRec = (v: unknown): v is Record<string, unknown> =>
	Boolean(v && typeof v === "object" && !Array.isArray(v));

const hexEqual = (a: string, b: string): boolean =>
	SHA256_RE.test(a) && SHA256_RE.test(b) && timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

function parseAssetDigest(raw: unknown): CoreUpdateAsset | undefined {
	if (!isRec(raw)) return undefined;
	const { filename, size, sha256 } = raw;
	return isSafeName(filename) && isPosInt(size) && isSha(sha256) ? { filename, size, sha256 } : undefined;
}

/** Parses optional signed `delta` and `layers` metadata from a verified `core-manifest.json` buffer. */
export function parseManifestDiffMeta(rawManifestBytes: Uint8Array): {
	readonly delta?: DeltaAssetMeta;
	readonly layers?: LayersMeta;
} {
	try {
		const raw: unknown = JSON.parse(Buffer.from(rawManifestBytes).toString("utf8"));
		if (!isRec(raw)) return {};
		const d = isRec(raw.delta) ? raw.delta : undefined;
		const dBase = d ? parseAssetDigest(d) : undefined;
		const delta =
			d &&
			dBase &&
			typeof d.fromVersion === "string" &&
			d.fromVersion.trim() &&
			isPosInt(d.fromSeq) &&
			isSha(d.fromAssetSha256)
				? { ...dBase, fromVersion: d.fromVersion, fromSeq: d.fromSeq, fromAssetSha256: d.fromAssetSha256 }
				: undefined;
		const l = isRec(raw.layers) && isSha(raw.layers.depsSha256) ? raw.layers : undefined;
		const app = l ? parseAssetDigest(l.app) : undefined;
		const layers = l && app ? { app, depsSha256: l.depsSha256 as string } : undefined;
		return { ...(delta ? { delta } : {}), ...(layers ? { layers } : {}) };
	} catch {
		return {};
	}
}

/** Computes the deterministic SHA-256 digest of all `node_modules/*` manifest entries. */
export function computeDepsSha256(files: Readonly<Record<string, string>>): string | null {
	const entries = Object.entries(files)
		.filter(([rel]) => rel.startsWith("node_modules/"))
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	if (entries.length === 0) return null;
	return computeSha256Hex(Buffer.from(entries.map(([rel, sha]) => `${rel}:${sha}\n`).join(""), "utf8"));
}

function readVerifiedActiveSlot(
	baseDir: string,
	activeState: ActiveCoreState,
	verifyOptions: VerifyManifestOptions,
): { readonly slotDir: string; readonly manifest: CoreUpdateManifest } | null {
	const cur = activeState.current;
	if (cur?.status !== "confirmed" || !isSafeName(cur.slotId)) return null;
	const slotDir = join(baseDir, CORE_SLOTS_DIR_NAME, cur.slotId);
	const mPath = join(slotDir, MANIFEST_FILENAME);
	const sPath = join(slotDir, MANIFEST_SIG_FILENAME);
	try {
		const stat = fs.lstatSync(slotDir);
		if (stat.isSymbolicLink() || !stat.isDirectory() || !fs.existsSync(mPath) || !fs.existsSync(sPath)) {
			return null;
		}
		const mStat = fs.lstatSync(mPath);
		const sStat = fs.lstatSync(sPath);
		if (mStat.isSymbolicLink() || !mStat.isFile() || sStat.isSymbolicLink() || !sStat.isFile()) {
			return null;
		}
		const verified = verifySignedManifest(fs.readFileSync(mPath), fs.readFileSync(sPath, "utf8"), {
			...verifyOptions,
			highWaterSeq: Math.min(activeState.highWaterSeq, cur.seq),
			allowEqualSeq: true,
		});
		return verified.ok && verified.slotId === cur.slotId ? { slotDir, manifest: verified.manifest } : null;
	} catch {
		return null;
	}
}

/** Selects Tier 1 (`delta`) or Tier 2 (`app-layer`) when the active confirmed slot matches. */
export function selectDiffDownloadPlan(
	baseDir: string,
	activeState: ActiveCoreState,
	diffMeta: { readonly delta?: DeltaAssetMeta; readonly layers?: LayersMeta },
	verifyOptions: VerifyManifestOptions,
): DiffDownloadPlan | null {
	if (!diffMeta.delta && !diffMeta.layers) return null;
	const prev = readVerifiedActiveSlot(baseDir, activeState, verifyOptions);
	if (!prev) return null;
	const { delta, layers } = diffMeta;
	if (
		delta &&
		prev.manifest.version === delta.fromVersion &&
		prev.manifest.seq === delta.fromSeq &&
		hexEqual(prev.manifest.asset.sha256, delta.fromAssetSha256)
	) {
		return {
			tier: "delta",
			filename: delta.filename,
			size: delta.size,
			sha256: delta.sha256,
			prevSlotDir: prev.slotDir,
		};
	}
	if (layers) {
		const prevDeps = computeDepsSha256(prev.manifest.files);
		if (prevDeps && hexEqual(prevDeps, layers.depsSha256)) {
			return { tier: "app-layer", ...layers.app, prevSlotDir: prev.slotDir };
		}
	}
	return null;
}

function copyVerifiedUnchangedFiles(
	prevSlotDir: string,
	stagingDir: string,
	expectedFiles: Readonly<Record<string, string>>,
	reuseFilter: (relPath: string) => boolean,
): void {
	const srcRoot = resolve(prevSlotDir);
	const realSrcRoot = fs.realpathSync(srcRoot);
	const dstRoot = resolve(stagingDir);
	for (const [rel, expectedHash] of Object.entries(expectedFiles)) {
		if (!reuseFilter(rel) || normalizeSafeRelativePath(rel) !== rel) continue;
		const src = resolve(srcRoot, ...rel.split("/"));
		const dst = resolve(dstRoot, ...rel.split("/"));
		if (!src.startsWith(`${srcRoot}${sep}`) || !dst.startsWith(`${dstRoot}${sep}`)) continue;
		try {
			const stat = fs.lstatSync(src);
			if (stat.isSymbolicLink() || !stat.isFile()) continue;
			const realSrc = fs.realpathSync(src);
			if (!realSrc.startsWith(`${realSrcRoot}${sep}`)) continue;
			const bytes = fs.readFileSync(realSrc);
			if (!hexEqual(computeSha256Hex(bytes), expectedHash)) continue;
			fs.mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
			fs.writeFileSync(dst, bytes, { mode: 0o600 });
		} catch {
			// Overlay tarball must supply missing/changed files or verifySlotFiles will reject.
		}
	}
}

/** Stages a verified incremental (`delta` or `app-layer`) tarball by reusing hash-verified files from `prevSlotDir`. */
export function stageVerifiedDiffTarball(params: {
	readonly baseDir: string;
	readonly rawManifestBytes: Uint8Array;
	readonly sigBase64: string;
	readonly tarballBytes: Uint8Array;
	readonly expectedAsset: { readonly size: number; readonly sha256: string };
	readonly prevSlotDir: string;
	readonly reuseFilter: (relPath: string) => boolean;
	readonly verifyOptions: VerifyManifestOptions;
}): StageCoreTarballResult {
	const verified = verifySignedManifest(params.rawManifestBytes, params.sigBase64, {
		...params.verifyOptions,
		allowEqualSeq: false,
	});
	if (!verified.ok) return verified;
	const { manifest, slotId } = verified;
	if (params.tarballBytes.byteLength !== params.expectedAsset.size) {
		return { ok: false, reason: `diff tarball size mismatch: expected ${params.expectedAsset.size}` };
	}
	if (!hexEqual(computeSha256Hex(params.tarballBytes), params.expectedAsset.sha256)) {
		return { ok: false, reason: "diff tarball sha256 mismatch" };
	}
	const slotsRoot = join(params.baseDir, CORE_SLOTS_DIR_NAME);
	fs.mkdirSync(slotsRoot, { recursive: true, mode: 0o700 });
	const finalSlotDir = join(slotsRoot, slotId);
	const stagingDir = join(slotsRoot, `.staging-${slotId}-${randomBytes(4).toString("hex")}`);
	try {
		fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
		copyVerifiedUnchangedFiles(params.prevSlotDir, stagingDir, manifest.files, params.reuseFilter);
		const extracted = extractTarGzSafe(params.tarballBytes, stagingDir);
		if (extracted.files.some((f) => SLOT_META.has(f))) {
			throw new Error("Tarball must not contain reserved core-manifest metadata files");
		}
		fs.writeFileSync(join(stagingDir, MANIFEST_FILENAME), params.rawManifestBytes, { mode: 0o600 });
		fs.writeFileSync(join(stagingDir, MANIFEST_SIG_FILENAME), params.sigBase64.trim(), { mode: 0o600 });
		const filesOk = verifySlotFiles(stagingDir, manifest.files);
		if (!filesOk.ok) {
			fs.rmSync(stagingDir, { recursive: true, force: true });
			return filesOk;
		}
		fs.chmodSync(stagingDir, 0o700);
		if (fs.existsSync(finalSlotDir)) fs.rmSync(finalSlotDir, { recursive: true, force: true });
		fs.renameSync(stagingDir, finalSlotDir);
		return { ok: true, slotId, slotDir: finalSlotDir, manifest };
	} catch (err) {
		fs.rmSync(stagingDir, { recursive: true, force: true });
		return { ok: false, reason: err instanceof Error ? err.message : String(err) };
	}
}

/** Attempts Tier 1 (`delta`) or Tier 2 (`app-layer`) download + staging; returns null on failure to fall back cleanly. */
export async function tryStageIncrementalTier(
	deps: IncrementalStageDeps,
): Promise<StageCoreTarballResult | null> {
	const { verified } = deps;
	const plan = selectDiffDownloadPlan(
		deps.baseDir,
		verified.activeState,
		parseManifestDiffMeta(verified.rawManifestBytes),
		verified.verifyOptions,
	);
	if (!plan) return null;
	const assetUrl = plan.size <= deps.maxTarballBytes ? verified.resolveAssetUrl(plan.filename) : null;
	if (!assetUrl) {
		deps.onLog?.(
			"warn",
			"core update diff asset unavailable or over cap, falling back to full tarball",
			plan,
		);
		return null;
	}
	try {
		const tarballBytes = await deps.download(assetUrl, plan.filename, plan.size);
		const staged = stageVerifiedDiffTarball({
			baseDir: deps.baseDir,
			rawManifestBytes: verified.rawManifestBytes,
			sigBase64: verified.sigBase64,
			tarballBytes,
			expectedAsset: { size: plan.size, sha256: plan.sha256 },
			prevSlotDir: plan.prevSlotDir,
			reuseFilter: plan.tier === "delta" ? () => true : (rel) => rel.startsWith("node_modules/"),
			verifyOptions: verified.verifyOptions,
		});
		if (staged.ok) {
			deps.onLog?.("info", "core update staged via incremental tier", {
				tier: plan.tier,
				version: verified.manifest.version,
			});
			return staged;
		}
		deps.onLog?.("warn", "core update incremental staging failed, falling back to full tarball", {
			tier: plan.tier,
			reason: staged.reason,
		});
	} catch (error) {
		deps.onLog?.("warn", "core update incremental download failed, falling back to full tarball", {
			tier: plan.tier,
			message: error instanceof Error ? error.message : String(error),
		});
	}
	return null;
}
