import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, mkdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import type { PluginsExportSidecarDatasetFormat } from "@gyoungwe/drone-contracts/nsh-protocol";
import * as sg from "../../nsh-host/handlers/settings-guards";
import { NshHostError } from "../../nsh-host/types";
import type { CuratedDatasetViewerEngine } from "./dataset";
import type { DatasetExportLimits } from "./dataset-xlsx-export";

const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu;
const SAFE_BASENAME_CHAR_RE = /[^A-Za-z0-9._-]+/gu;

export interface ExportDatasetToDiskInput {
	readonly dataset: CuratedDatasetViewerEngine;
	readonly projectCwd: string | undefined;
	readonly allowedRoots?: readonly string[];
	readonly format: PluginsExportSidecarDatasetFormat;
	readonly filename?: string;
	readonly outputPath?: string;
	readonly limits?: DatasetExportLimits;
}

export interface ExportDatasetToDiskResult {
	readonly format: PluginsExportSidecarDatasetFormat;
	readonly savedPath: string;
	readonly filename: string;
	readonly bytes: number;
	readonly truncated: boolean;
	readonly truncationNote?: string;
	readonly revision: number;
	readonly contentBuffer: Buffer;
	readonly csvText?: string;
}

function assertValidPathText(value: string, label: string): string {
	const trimmed = value.trim();
	if (
		!trimmed ||
		trimmed.length > 1_024 ||
		trimmed.includes("\0") ||
		hasControlChar(trimmed, { includeLineSeparators: true })
	) {
		throw new NshHostError("INVALID_PATH", `Invalid ${label}`);
	}
	return trimmed;
}

export function sanitizeDatasetExportFilename(
	rawFilename: string | undefined,
	format: PluginsExportSidecarDatasetFormat,
	fallbackSlug?: string,
): string {
	const ext = format === "xlsx" ? ".xlsx" : ".csv";
	if (rawFilename?.trim()) {
		const trimmed = assertValidPathText(rawFilename, "export filename");
		if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
			throw new NshHostError("INVALID_PATH", "Export filename must not contain path separators or traversal");
		}
		const stemRaw = trimmed.toLowerCase().endsWith(ext)
			? trimmed.slice(0, -ext.length)
			: trimmed.replace(/\.(?:xlsx|csv)$/iu, "");
		const stem = stemRaw
			.replaceAll(SAFE_BASENAME_CHAR_RE, "-")
			.replaceAll(/^-+|-+$/gu, "")
			.slice(0, 100);
		if (!stem || WINDOWS_RESERVED_RE.test(stem)) {
			throw new NshHostError("INVALID_PATH", "Export filename is invalid or reserved");
		}
		return `${stem}${ext}`;
	}
	const slug = (fallbackSlug ?? "")
		.replaceAll(SAFE_BASENAME_CHAR_RE, "-")
		.replaceAll(/^-+|-+$/gu, "")
		.slice(0, 48);
	const base = slug && !WINDOWS_RESERVED_RE.test(slug) ? `curated-dataset-${slug}` : "curated-dataset";
	return `${base}${ext}`;
}

async function resolveCanonicalRoots(
	projectCwd: string,
	allowedRoots?: readonly string[],
): Promise<string[]> {
	const resolvedProj = resolve(projectCwd);
	await sg.assertNoSymlinkAncestors(resolvedProj);
	const canonicalProj = realpathSync.native(resolvedProj);
	sg.assertNotProtectedDir(canonicalProj);
	const roots = [canonicalProj];
	for (const rawRoot of allowedRoots ?? []) {
		if (!rawRoot?.trim()) continue;
		try {
			const resRoot = resolve(rawRoot);
			await sg.assertNoSymlinkAncestors(resRoot);
			const canonRoot = realpathSync.native(resRoot);
			sg.assertNotProtectedDir(canonRoot);
			if (!roots.includes(canonRoot)) roots.push(canonRoot);
		} catch {
			// Skip unreadable or protected auxiliary workspace roots.
		}
	}
	return roots;
}

async function resolveSafeTargetPath(
	canonicalProj: string,
	authorizedRoots: readonly string[],
	format: PluginsExportSidecarDatasetFormat,
	filename: string | undefined,
	outputPath: string | undefined,
	runId: string | null,
): Promise<{ readonly finalPath: string; readonly parentDir: string }> {
	const ext = format === "xlsx" ? ".xlsx" : ".csv";
	if (!outputPath?.trim()) {
		const safeName = sanitizeDatasetExportFilename(filename, format, runId ?? undefined);
		const parentDir = join(canonicalProj, "exports");
		return { finalPath: resolve(parentDir, safeName), parentDir };
	}
	const trimmed = assertValidPathText(outputPath, "outputPath");
	if (process.platform !== "win32" && trimmed.includes("\\")) {
		throw new NshHostError("INVALID_PATH", "Export outputPath must not contain backslashes on POSIX");
	}
	const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(canonicalProj, trimmed);
	const baseName = basename(candidate);
	if (!baseName || baseName === "." || baseName === ".." || WINDOWS_RESERVED_RE.test(baseName)) {
		throw new NshHostError("INVALID_PATH", "Export outputPath filename is invalid or reserved");
	}
	if (extname(baseName).toLowerCase() !== ext) {
		throw new NshHostError("INVALID_PATH", `Export outputPath must end with ${ext}`);
	}
	const matchingRoot = authorizedRoots.find((root) => sg.isWithinDirectory(candidate, root));
	if (!matchingRoot) {
		throw new NshHostError("FORBIDDEN", "Export outputPath escapes authorized workspace roots");
	}
	const rel = relative(matchingRoot, candidate);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
		throw new NshHostError("FORBIDDEN", "Export outputPath escapes authorized workspace roots");
	}
	if (trimmed.split(/[\\/]/u).some((seg) => seg === "..")) {
		throw new NshHostError("INVALID_PATH", "Export outputPath must not contain path traversal segments");
	}
	for (const seg of rel.split(/[\\/]/u)) {
		if (!seg || WINDOWS_RESERVED_RE.test(seg) || /[\s.]$/u.test(seg)) {
			throw new NshHostError("INVALID_PATH", "Export outputPath contains an invalid or reserved segment");
		}
	}
	return { finalPath: candidate, parentDir: dirname(candidate) };
}

async function assertTargetSafeAndEnsureDir(
	parentDir: string,
	finalPath: string,
	authorizedRoots: readonly string[],
): Promise<string> {
	let ancestor = parentDir;
	while (!(await lstat(ancestor).catch(() => null))) {
		const up = dirname(ancestor);
		if (up === ancestor) break;
		ancestor = up;
	}
	await sg.assertNoSymlinkAncestors(ancestor);
	const ancStat = await lstat(ancestor).catch(() => null);
	if (!ancStat || ancStat.isSymbolicLink() || !ancStat.isDirectory()) {
		throw new NshHostError("FORBIDDEN", "Refused symlink or non-directory export parent");
	}
	const realAnc = await realpath(ancestor);
	if (!authorizedRoots.some((root) => sg.isWithinDirectory(realAnc, root))) {
		throw new NshHostError("FORBIDDEN", "Export directory resolves outside authorized roots");
	}
	await mkdir(parentDir, { recursive: true, mode: 0o700 });
	await sg.assertNoSymlinkAncestors(parentDir);
	const realParent = await realpath(parentDir);
	if (!authorizedRoots.some((root) => sg.isWithinDirectory(realParent, root))) {
		throw new NshHostError("FORBIDDEN", "Export directory resolves outside authorized roots");
	}
	const canonFinal = resolve(realParent, basename(finalPath));
	const existing = await lstat(canonFinal).catch(() => null);
	if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
		throw new NshHostError("FORBIDDEN", "Refused symlink or non-file at export target");
	}
	return canonFinal;
}

/** Atomically exports a Curated Dataset to disk (`.xlsx` or `.csv`) with strict workspace boundary checks. */
export async function exportDatasetToDisk(
	input: ExportDatasetToDiskInput,
): Promise<ExportDatasetToDiskResult> {
	if (!input.projectCwd?.trim()) {
		throw new NshHostError("INVALID_ARGS", "Sidecar instance has no projectCwd for dataset export");
	}
	const authorizedRoots = await resolveCanonicalRoots(input.projectCwd, input.allowedRoots);
	const canonicalProj = authorizedRoots[0] ?? resolve(input.projectCwd);
	const progress = input.dataset.getProgress();
	const { finalPath, parentDir } = await resolveSafeTargetPath(
		canonicalProj,
		authorizedRoots,
		input.format,
		input.filename,
		input.outputPath,
		progress.runId,
	);
	const safeFinalPath = await assertTargetSafeAndEnsureDir(parentDir, finalPath, authorizedRoots);

	let contentBuffer: Buffer;
	let csvText: string | undefined;
	let truncated: boolean;
	let truncationNote: string | undefined;
	if (input.format === "csv") {
		const res = input.dataset.exportCsvWithMeta(input.limits);
		csvText = res.csv;
		contentBuffer = Buffer.from(res.csv, "utf8");
		truncated = res.truncated;
		truncationNote = res.truncationNote;
	} else {
		const res = input.dataset.exportXlsxWithMeta(input.limits);
		contentBuffer = res.buffer;
		truncated = res.truncated;
		truncationNote = res.truncationNote;
	}

	const tmpPath = `${safeFinalPath}.${randomBytes(8).toString("hex")}.tmp`;
	try {
		await writeFile(tmpPath, contentBuffer, { mode: 0o600, flag: "wx" });
		await rename(tmpPath, safeFinalPath);
	} catch (err) {
		await unlink(tmpPath).catch(() => undefined);
		throw err;
	}

	return {
		format: input.format,
		savedPath: safeFinalPath,
		filename: basename(safeFinalPath),
		bytes: contentBuffer.length,
		truncated,
		...(truncationNote ? { truncationNote } : {}),
		revision: progress.revision,
		contentBuffer,
		...(csvText !== undefined ? { csvText } : {}),
	};
}

/** Builds the `plugins.sidecarAction` export payload while keeping `supervisor.ts` concise. */
export function toSidecarExportActionResult(exported: ExportDatasetToDiskResult) {
	return {
		ok: true as const,
		revision: exported.revision,
		data: {
			format: exported.format,
			savedPath: exported.savedPath,
			filename: exported.filename,
			bytes: exported.bytes,
			truncated: exported.truncated,
			...(exported.truncationNote ? { truncationNote: exported.truncationNote } : {}),
			...(exported.csvText !== undefined
				? { csv: exported.csvText }
				: { xlsxBase64: exported.contentBuffer.toString("base64") }),
		},
	};
}
