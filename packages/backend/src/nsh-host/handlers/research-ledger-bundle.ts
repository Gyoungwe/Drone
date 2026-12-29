import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { redactSecrets, stripUrlCredentialsAndQuery } from "@gyoungwe/drone-contracts";
import type {
	ResearchLedgerExportSkippedFile,
	ResearchLedgerSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { createZipArchive, type ZipEntryInput } from "../../zip-writer";
import { assertAllowedAttachmentLocation } from "./conversation-file-guards";
import { renderDiscoveryReportMarkdown } from "./research-ledger-report";
import { isInsideDir } from "./research-plans";

const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;
const MAX_FIGURE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BUNDLE_BYTES = 100 * 1024 * 1024;
const FIGURE_EXTENSIONS = new Set([".png", ".svg", ".pdf", ".jpg", ".jpeg", ".webp"]);
const BLOCKED_BIO_EXTENSIONS = [
	".fastq.gz",
	".fq.gz",
	".vcf.gz",
	".fastq",
	".fq",
	".bam",
	".cram",
	".h5ad",
	".rds",
	".loom",
	".parquet",
] as const;
const SENSITIVE_NAME_RE = /(?:^\.env|\.pem$|\.key$|secret|credential)/i;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/;

function sha256Hex(data: Buffer | string): string {
	return createHash("sha256").update(data).digest("hex");
}

function redactTextForBundle(text: string): { text: string; count: number } {
	let count = 0;
	const stripped = stripUrlCredentialsAndQuery(text);
	if (stripped !== text) {
		count += 1;
	}
	const scrubbed = redactSecrets(
		stripped,
		() => {
			count += 1;
		},
		undefined,
		{ highEntropy: false },
	);
	return { text: scrubbed, count };
}

function classifyBlockedRelativePath(relPath: string): string | null {
	const trimmed = relPath.trim();
	if (!trimmed || trimmed.startsWith("/") || trimmed.includes("\\") || DRIVE_PREFIX_RE.test(trimmed)) {
		return "unsafe_path";
	}
	for (let i = 0; i < trimmed.length; i += 1) {
		const code = trimmed.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return "unsafe_path";
	}
	const segments = trimmed.split("/");
	if (segments.some((s) => s === "" || s === "." || s === "..")) return "unsafe_path";
	if (
		segments.some((s) => {
			const low = s.toLowerCase();
			return low === ".pi" || low === ".git";
		})
	) {
		return "sensitive_directory";
	}
	const lowerName = basename(trimmed).toLowerCase();
	if (SENSITIVE_NAME_RE.test(lowerName)) return "sensitive_file";
	if (BLOCKED_BIO_EXTENSIONS.some((ext) => lowerName.endsWith(ext))) return "blocked_large_bio_data";
	return null;
}

async function readSafeProjectArtifact(
	realProjectDir: string,
	relPath: string,
	maxBytes: number,
): Promise<{ ok: true; data: Buffer; normalizedRel: string } | { ok: false; reason: string }> {
	const blocked = classifyBlockedRelativePath(relPath);
	if (blocked) return { ok: false, reason: blocked };
	const segments = relPath.trim().split("/");
	let cursor = realProjectDir;
	for (const seg of segments) {
		cursor = join(cursor, seg);
		const info = await lstat(cursor).catch(() => null);
		if (!info) return { ok: false, reason: "not_found" };
		if (info.isSymbolicLink()) return { ok: false, reason: "symlink_rejected" };
	}
	let realFile: string;
	try {
		realFile = await realpath(cursor);
		assertAllowedAttachmentLocation(realFile);
	} catch {
		return { ok: false, reason: "blocked_location" };
	}
	if (!isInsideDir(realProjectDir, realFile)) return { ok: false, reason: "escapes_project_dir" };
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	let handle: Awaited<ReturnType<typeof open>> | null = null;
	try {
		handle = await open(realFile, flags);
		const st = await handle.stat();
		if (!st.isFile()) return { ok: false, reason: "not_regular_file" };
		if (st.size > maxBytes) return { ok: false, reason: "exceeds_file_size_limit" };
		const data = await handle.readFile();
		if (data.length > maxBytes) return { ok: false, reason: "exceeds_file_size_limit" };
		return { ok: true, data, normalizedRel: segments.join("/") };
	} catch {
		return { ok: false, reason: "unreadable" };
	} finally {
		await handle?.close();
	}
}

export interface BuildDiscoveryBundleOptions {
	readonly realProjectDir: string;
	readonly snapshot: ResearchLedgerSnapshot;
	readonly includeScripts: boolean;
	readonly includeFigures: boolean;
	readonly droneVersion: string;
	readonly sessionModels?: readonly string[];
	readonly exportedAt?: string;
}

export interface BuiltDiscoveryBundle {
	readonly zipBuffer: Buffer;
	readonly sha256: string;
	readonly bytes: number;
	readonly fileCount: number;
	readonly skippedFiles: readonly ResearchLedgerExportSkippedFile[];
	readonly redactedCount: number;
}

interface BundleAccumulator {
	readonly entries: ZipEntryInput[];
	readonly manifest: Record<string, { sha256: string; bytes: number }>;
	readonly skippedFiles: ResearchLedgerExportSkippedFile[];
	redactedCount: number;
	totalBytes: number;
}

function addBundleEntry(acc: BundleAccumulator, name: string, data: Buffer): void {
	acc.totalBytes += data.length;
	acc.entries.push({ name, data });
	acc.manifest[name] = { sha256: sha256Hex(data), bytes: data.length };
}

function prefixBundlePath(prefix: "figures" | "scripts", rel: string): string {
	const head = `${prefix}/`;
	return rel.toLowerCase().startsWith(head) && rel.length > head.length ? rel : `${head}${rel}`;
}

async function appendScriptEntries(
	acc: BundleAccumulator,
	realProjectDir: string,
	snapshot: ResearchLedgerSnapshot,
): Promise<void> {
	const scriptPaths = new Set<string>();
	for (const f of snapshot.findings) {
		for (const p of f.scriptPaths ?? []) {
			const trimmed = p.trim();
			if (trimmed) scriptPaths.add(trimmed);
		}
		for (const tf of f.trackedFiles ?? []) {
			if (tf.role === "script" && tf.path.trim()) scriptPaths.add(tf.path.trim());
		}
	}
	for (const n of snapshot.nullChecks) {
		const trimmed = n.scriptPath?.trim();
		if (trimmed) scriptPaths.add(trimmed);
	}
	for (const rel of scriptPaths) {
		const res = await readSafeProjectArtifact(realProjectDir, rel, MAX_SCRIPT_BYTES);
		if (!res.ok) {
			acc.skippedFiles.push({ path: rel, reason: res.reason });
			continue;
		}
		const entryName = prefixBundlePath("scripts", res.normalizedRel);
		if (Object.hasOwn(acc.manifest, entryName)) continue;
		const red = redactTextForBundle(res.data.toString("utf8"));
		const buf = Buffer.from(red.text, "utf8");
		if (acc.totalBytes + buf.length > MAX_TOTAL_BUNDLE_BYTES) {
			acc.skippedFiles.push({ path: rel, reason: "exceeds_bundle_size_limit" });
			continue;
		}
		acc.redactedCount += red.count;
		addBundleEntry(acc, entryName, buf);
	}
}

async function appendFigureEntries(
	acc: BundleAccumulator,
	realProjectDir: string,
	snapshot: ResearchLedgerSnapshot,
): Promise<void> {
	const figurePaths = new Set<string>();
	for (const f of snapshot.findings) {
		for (const p of f.figurePaths ?? []) {
			const trimmed = p.trim();
			if (trimmed) figurePaths.add(trimmed);
		}
		for (const tf of f.trackedFiles ?? []) {
			if (tf.role === "figure" && tf.path.trim()) figurePaths.add(tf.path.trim());
		}
	}
	for (const rel of figurePaths) {
		const blocked = classifyBlockedRelativePath(rel);
		if (blocked) {
			acc.skippedFiles.push({ path: rel, reason: blocked });
			continue;
		}
		const ext = extname(rel).toLowerCase();
		if (!FIGURE_EXTENSIONS.has(ext)) {
			acc.skippedFiles.push({ path: rel, reason: "unsupported_figure_extension" });
			continue;
		}
		const res = await readSafeProjectArtifact(realProjectDir, rel, MAX_FIGURE_BYTES);
		if (!res.ok) {
			acc.skippedFiles.push({ path: rel, reason: res.reason });
			continue;
		}
		const entryName = prefixBundlePath("figures", res.normalizedRel);
		if (Object.hasOwn(acc.manifest, entryName)) continue;
		let buf = res.data;
		if (ext === ".svg") {
			const red = redactTextForBundle(buf.toString("utf8"));
			acc.redactedCount += red.count;
			buf = Buffer.from(red.text, "utf8");
		}
		if (acc.totalBytes + buf.length > MAX_TOTAL_BUNDLE_BYTES) {
			acc.skippedFiles.push({ path: rel, reason: "exceeds_bundle_size_limit" });
			continue;
		}
		addBundleEntry(acc, entryName, buf);
	}
}

function summarizeBundleFreshness(snapshot: ResearchLedgerSnapshot) {
	const freshness = Object.values(snapshot.freshnessByFindingId ?? {});
	const validities = Object.values(snapshot.humanReviewValidityByFindingId ?? {});
	return {
		staleOrMissingFiles: freshness.filter(
			(f) => f.fileFreshness === "stale_file" || f.fileFreshness === "missing_file",
		).length,
		scopeDriftFindings: freshness.filter((f) => f.scopeStatus === "scope_drift").length,
		waivedFindings: freshness.filter((f) => f.scopeStatus === "waived").length,
		invalidatedHumanReviews: validities.filter((v) => v !== "current").length,
		hasPendingScopeChange: Boolean(snapshot.pendingScopeChange),
	};
}

export async function buildDiscoveryBundleZip(
	options: BuildDiscoveryBundleOptions,
): Promise<BuiltDiscoveryBundle> {
	const acc: BundleAccumulator = {
		entries: [],
		manifest: {},
		skippedFiles: [],
		redactedCount: 0,
		totalBytes: 0,
	};

	const reportRedacted = redactTextForBundle(renderDiscoveryReportMarkdown(options.snapshot));
	acc.redactedCount += reportRedacted.count;
	addBundleEntry(acc, "REPORT.md", Buffer.from(reportRedacted.text, "utf8"));

	const ledgerRedacted = redactTextForBundle(JSON.stringify(options.snapshot, null, 2));
	acc.redactedCount += ledgerRedacted.count;
	addBundleEntry(acc, "ledger.json", Buffer.from(ledgerRedacted.text, "utf8"));

	if (options.includeScripts) await appendScriptEntries(acc, options.realProjectDir, options.snapshot);
	if (options.includeFigures) await appendFigureEntries(acc, options.realProjectDir, options.snapshot);

	const models = [
		...new Set([
			...(options.sessionModels ?? []),
			...(options.snapshot.auditMeta.lastModel ? [options.snapshot.auditMeta.lastModel] : []),
		]),
	];
	const scope = options.snapshot.activeScope;
	const provenanceObj = {
		schemaVersion: 1,
		ledgerSchemaVersion: options.snapshot.schemaVersion,
		droneVersion: options.droneVersion,
		nodeVersion: process.version,
		platform: process.platform,
		arch: process.arch,
		exportedAt: options.exportedAt ?? new Date().toISOString(),
		models,
		...(scope
			? {
					activeScope: {
						scopeVersion: scope.scopeVersion,
						cohortLabel: scope.cohortLabel,
						manifestHash: scope.manifestHash,
						updatedAt: scope.updatedAt,
					},
				}
			: {}),
		freshnessSummary: summarizeBundleFreshness(options.snapshot),
		files: acc.manifest,
	};
	const provRedacted = redactTextForBundle(JSON.stringify(provenanceObj, null, 2));
	acc.redactedCount += provRedacted.count;
	acc.entries.push({ name: "provenance.json", data: Buffer.from(provRedacted.text, "utf8") });

	const zipBuffer = createZipArchive(acc.entries);
	return {
		zipBuffer,
		sha256: sha256Hex(zipBuffer),
		bytes: zipBuffer.length,
		fileCount: acc.entries.length,
		skippedFiles: acc.skippedFiles,
		redactedCount: acc.redactedCount,
	};
}
