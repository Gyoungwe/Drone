import * as fs from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import type {
	SlideDeckRecord,
	SlideExportNativeParams,
	SlideExportNativeResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { type NshHostContext, NshHostError } from "../types";
import { assertNoSymlinkAncestors } from "./settings-guards";
import { hasControlChars } from "./skills-security";
import { defaultSlidesExec, getSlidesRuntimePaths, type SlidesExecFn } from "./slides-runtime";
import { assertDeckSubpath } from "./slides-store";

const SAFE_OUTPUT_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/iu;
const EXPORT_TIMEOUT_MS = 180_000;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LH_SIG = 0x04034b50;
export const MAX_PPTX_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 4096;
export const MAX_ZIP_ENTRY_BYTES = 4 * 1024 * 1024;
export const MAX_ZIP_TOTAL_BYTES = 32 * 1024 * 1024;
const PPTX_INSPECT_ENTRY_RE = /^ppt\/(?:slides\/slide|charts\/chart(?:Ex)?)\d+\.xml$/iu;

export interface ReadZipOptions {
	readonly entryFilter?: RegExp;
	readonly maxEntryBytes?: number;
	readonly maxTotalBytes?: number;
	readonly maxEntries?: number;
}

export interface SlidesExportDeps {
	readonly execImpl?: SlidesExecFn;
	readonly platform?: NodeJS.Platform;
	readonly timeoutMs?: number;
}

function fail(code: string, msg: string): never {
	throw new NshHostError(code, msg);
}

export function normalizeExportOutputName(rawName: string | undefined, fallbackSlug: string): string {
	const raw = (rawName?.trim() || `${fallbackSlug}.pptx`).trim();
	if (hasControlChars(raw) || raw.includes("/") || raw.includes("\\") || raw.includes("..")) {
		fail("INVALID_ARGS", `Invalid export outputName: ${raw.slice(0, 64)}`);
	}
	const base = extname(raw).toLowerCase() === ".pptx" ? basename(raw, extname(raw)) : raw;
	const clean = base
		.replaceAll(/[^a-z0-9._-]+/giu, "-")
		.replaceAll(/^-+|-+$/gu, "")
		.slice(0, 72);
	if (!clean || !SAFE_OUTPUT_RE.test(clean)) {
		fail("INVALID_ARGS", `Invalid export outputName: ${raw.slice(0, 64)}`);
	}
	return `${clean}.pptx`;
}

export function buildSvgToPptxArgs(opts: {
	readonly scriptPath: string;
	readonly deckDir: string;
	readonly outputPath: string;
	readonly mode: "native" | "roundtrip";
	readonly nativeChartsAndTables: boolean;
	readonly pptxStructure?: "flat" | "structured";
	readonly hasSpecLock?: boolean;
}): string[] {
	const args: string[] = [opts.scriptPath, opts.deckDir, "-o", opts.outputPath];
	if (opts.mode === "roundtrip") {
		args.push("--roundtrip");
	} else if (opts.hasSpecLock === false) {
		args.push("--enable-dangerous-nonconforming-svg-export");
	}
	if (opts.nativeChartsAndTables) {
		args.push("--native-charts-and-tables");
	}
	if (opts.pptxStructure === "flat" || opts.pptxStructure === "structured") {
		args.push("--pptx-structure", opts.pptxStructure);
	}
	return args;
}

/** Read bounded UTF-8 entries from a ZIP/PPTX buffer using only node:zlib (zero external deps). */
export function readZipEntries(buf: Buffer, opts: ReadZipOptions = {}): Map<string, Buffer> {
	const entries = new Map<string, Buffer>();
	const maxEntries = opts.maxEntries ?? MAX_ZIP_ENTRIES;
	const maxEntryBytes = opts.maxEntryBytes ?? MAX_ZIP_ENTRY_BYTES;
	const maxTotalBytes = opts.maxTotalBytes ?? MAX_ZIP_TOTAL_BYTES;
	let eocdOffset = -1;
	const minOffset = Math.max(0, buf.length - 65_557);
	for (let i = buf.length - 22; i >= minOffset; i--) {
		if (buf.readUInt32LE(i) === ZIP_EOCD_SIG) {
			eocdOffset = i;
			break;
		}
	}
	if (eocdOffset < 0) return entries;
	const cdSize = buf.readUInt32LE(eocdOffset + 12);
	const cdOffset = buf.readUInt32LE(eocdOffset + 16);
	let pos = cdOffset;
	const end = Math.min(buf.length, cdOffset + cdSize);
	let seenEntries = 0;
	let totalBytes = 0;
	while (pos + 46 <= end && buf.readUInt32LE(pos) === ZIP_CD_SIG) {
		seenEntries += 1;
		if (seenEntries > maxEntries) break;
		const method = buf.readUInt16LE(pos + 10);
		const compSize = buf.readUInt32LE(pos + 20);
		const nameLen = buf.readUInt16LE(pos + 28);
		const extraLen = buf.readUInt16LE(pos + 30);
		const commentLen = buf.readUInt16LE(pos + 32);
		const localOffset = buf.readUInt32LE(pos + 42);
		if (pos + 46 + nameLen > end) break;
		const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
		pos += 46 + nameLen + extraLen + commentLen;
		if (opts.entryFilter && !opts.entryFilter.test(name)) continue;
		if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== ZIP_LH_SIG) continue;
		const lhNameLen = buf.readUInt16LE(localOffset + 26);
		const lhExtraLen = buf.readUInt16LE(localOffset + 28);
		const dataStart = localOffset + 30 + lhNameLen + lhExtraLen;
		if (dataStart < 0 || compSize < 0 || dataStart + compSize > buf.length) continue;
		const compressed = buf.subarray(dataStart, dataStart + compSize);
		try {
			let data: Buffer | null = null;
			if (method === 0) {
				if (compressed.byteLength > maxEntryBytes) continue;
				data = compressed;
			} else if (method === 8) {
				data = inflateRawSync(compressed, { maxOutputLength: maxEntryBytes });
			}
			if (!data) continue;
			if (totalBytes + data.byteLength > maxTotalBytes) break;
			totalBytes += data.byteLength;
			entries.set(name, data);
		} catch {
			// Skip unreadable or oversized entries while preserving inspection of remaining XML parts.
		}
	}
	return entries;
}

export function inspectPptxNativeObjects(pptxPath: string): {
	readonly tables: number;
	readonly charts: number;
	readonly formulas: number;
} {
	try {
		const st = fs.lstatSync(pptxPath, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_PPTX_FILE_BYTES) {
			return { tables: 0, charts: 0, formulas: 0 };
		}
		const buf = fs.readFileSync(pptxPath);
		const entries = readZipEntries(buf, { entryFilter: PPTX_INSPECT_ENTRY_RE });
		let tables = 0;
		let charts = 0;
		let formulas = 0;
		for (const [name, data] of entries) {
			if (/^ppt\/charts\/chart\d+\.xml$/iu.test(name) || /^ppt\/charts\/chartEx\d+\.xml$/iu.test(name)) {
				charts += 1;
			}
			if (/^ppt\/slides\/slide\d+\.xml$/iu.test(name)) {
				const xml = data.toString("utf8");
				tables += (xml.match(/<a:tbl\b/gu) ?? []).length;
				formulas += (xml.match(/<m:oMath\b/gu) ?? []).length;
			}
		}
		return { tables, charts, formulas };
	} catch {
		return { tables: 0, charts: 0, formulas: 0 };
	}
}

const ROUTINE_EXPORT_NOTICE_PATTERNS: readonly RegExp[] = [
	/\bquality_gate=not-provided\b/iu,
	/\bdangerous_nonconforming_svg_export(?:=enabled)?\b/iu,
	/\bdangerous nonconforming SVG export\b/iu,
	/--enable-dangerous-nonconforming-svg-export\b/iu,
	/--native-charts-and-tables\s+replaces\s+shape-based\s+SVG\s+fallbacks\b/iu,
	/\bno deck language declared\b/iu,
	/^\s*\[POSTFLIGHT\]\s+status=.*\bwarning_categories=\d+/iu,
];

function isRoutineExportNotice(line: string): boolean {
	if (ROUTINE_EXPORT_NOTICE_PATTERNS.some((re) => re.test(line))) return true;
	if (
		/--native-charts-and-tables\b/iu.test(line) &&
		!/\b(?:error|fail(?:ed)?|block(?:s|ed)?|invalid|cannot|unsupported|missing|fallback|degraded)\b/iu.test(
			line,
		)
	) {
		return true;
	}
	return false;
}

export function extractWarnings(stdout: string, stderr: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const combined = `${stdout}\n${stderr}`.split(/\r?\n/u);
	for (const raw of combined) {
		const line = raw.trim();
		if (!line || isRoutineExportNotice(line)) continue;
		if (/\b(?:warn(?:ing)?|fallback|degraded)\b/iu.test(line)) {
			const clipped = line.slice(0, 240);
			if (seen.has(clipped)) continue;
			seen.add(clipped);
			out.push(clipped);
			if (out.length >= 12) break;
		}
	}
	return out;
}

const ERROR_LINE_RE =
	/^(?:error|fatal|svgnativeconversionerror|runtimeerror|valueerror|typeerror|keyerror|nativemarkerattributeerror|formulacompileerror)\s*:|\b(?:SvgNativeConversionError|RuntimeError|ValueError|TypeError|KeyError|NativeMarkerAttributeError|FormulaCompileError)\s*:/iu;

export function formatExportFailure(stdout: string, stderr: string, exitCode: number): string {
	const lines = `${stderr}\n${stdout}`
		.split(/\r?\n/u)
		.map((l) => l.trim())
		.filter(Boolean);
	const errorLines: string[] = [];
	const otherLines: string[] = [];
	const warningLines: string[] = [];
	for (const line of lines) {
		if (/^warning\s*:/iu.test(line)) {
			if (!isRoutineExportNotice(line)) warningLines.push(line);
			continue;
		}
		if (ERROR_LINE_RE.test(line)) {
			errorLines.push(line);
			continue;
		}
		if (!isRoutineExportNotice(line)) {
			otherLines.push(line);
		}
	}
	const prioritized = [...errorLines, ...otherLines, ...warningLines];
	const message = (prioritized.length > 0 ? prioritized : lines).join("\n").slice(0, 600);
	return message || `exit code ${exitCode}`;
}

export async function exportDeckToNativePptx(
	ctx: NshHostContext,
	deck: SlideDeckRecord,
	params: Omit<SlideExportNativeParams, "deckId">,
	deps: SlidesExportDeps = {},
): Promise<SlideExportNativeResult> {
	const startedAt = Date.now();
	const paths = getSlidesRuntimePaths(ctx.agentDir, deps.platform);
	const scriptPath = join(paths.skillDir, "scripts", "svg_to_pptx.py");
	const scriptStat = fs.lstatSync(scriptPath, { throwIfNoEntry: false });
	if (!scriptStat || scriptStat.isSymbolicLink() || !scriptStat.isFile()) {
		fail(
			"RUNTIME_NOT_INSTALLED",
			"ppt-master 演示引擎未安装或缺少 svg_to_pptx.py，请先在 Slide Studio 中安装引擎。",
		);
	}
	if (!fs.existsSync(paths.venvPython)) {
		fail("VENV_NOT_READY", "ppt-master 隔离 Python 环境尚未就绪，请先在 Slide Studio 中完成运行时配置。");
	}
	const fileName = normalizeExportOutputName(params.outputName, deck.slug);
	const relativePath = `exports/${fileName}`;
	const exportsDir = join(deck.deckDir, "exports");
	await assertNoSymlinkAncestors(exportsDir);
	await mkdir(exportsDir, { recursive: true, mode: 0o700 });
	const outputPath = await assertDeckSubpath(ctx, deck, relativePath);

	const hasRoundtrip = fs.existsSync(join(deck.deckDir, "analysis", "roundtrip_manifest.json"));
	const hasSpecLock = fs.existsSync(join(deck.deckDir, "spec_lock.md"));
	const mode: "native" | "roundtrip" =
		params.mode === "roundtrip"
			? "roundtrip"
			: params.mode === "native"
				? "native"
				: hasRoundtrip
					? "roundtrip"
					: "native";
	const nativeChartsAndTables = params.nativeChartsAndTables ?? true;
	const args = buildSvgToPptxArgs({
		scriptPath,
		deckDir: deck.deckDir,
		outputPath,
		mode,
		nativeChartsAndTables,
		pptxStructure: params.pptxStructure,
		hasSpecLock,
	});
	const execImpl = deps.execImpl ?? defaultSlidesExec;
	const res = await execImpl(paths.venvPython, args, {
		cwd: deck.deckDir,
		timeoutMs: deps.timeoutMs ?? EXPORT_TIMEOUT_MS,
	});
	if (res.exitCode !== 0) {
		const diag = formatExportFailure(res.stdout, res.stderr, res.exitCode);
		fail("EXPORT_FAILED", `PPTX 导出失败：${diag}`);
	}
	const outStat = fs.lstatSync(outputPath, { throwIfNoEntry: false });
	if (!outStat || outStat.isSymbolicLink() || !outStat.isFile() || outStat.size <= 0) {
		fail("EXPORT_FAILED", "PPTX 导出命令返回成功但未生成有效的 .pptx 文件");
	}
	const nativeObjects = inspectPptxNativeObjects(outputPath);
	const warnings = extractWarnings(res.stdout, res.stderr);
	return {
		ok: true,
		outputPath,
		relativePath,
		fileSizeBytes: outStat.size,
		mode,
		nativeObjects,
		warnings,
		durationMs: Date.now() - startedAt,
	};
}
