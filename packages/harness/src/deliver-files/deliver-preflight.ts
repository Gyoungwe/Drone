import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join, relative, sep } from "node:path";

export interface DanglingReference {
	file: string;
	reference: string;
	kind: "figure" | "table";
}

export interface DeliveryAuditSummary {
	scope: "manuscript-and-figures" | "figures" | "manuscript";
	rasterFiguresWithoutVector: string[];
	hasSourceData: boolean;
	hasReproducibilityManifest: boolean;
	danglingReferences: DanglingReference[];
	warnings: string[];
}

const MANUSCRIPT_TEXT_EXTS = new Set([".md", ".markdown", ".tex", ".qmd", ".rmd"]);
const MANUSCRIPT_BINARY_EXTS = new Set([".docx"]);
const RASTER_EXTS = new Set([".png", ".jpg", ".jpeg", ".tif", ".tiff", ".webp"]);
const VECTOR_EXTS = new Set([".pdf", ".svg", ".eps"]);
const FIGURE_DIR_RE = /(?:^|\/)(?:figures?|figs?|plots?)\//i;
const FIGURE_NAME_RE =
	/^(?:fig(?:ure)?|extended[_ -]?data[_ -]?fig|supp(?:lementary)?[_ -]?fig)[_ .-]*s?\d+/i;
const SOURCE_DATA_RE = /source[_ .-]?data/i;
const REPRO_PATH_RE = /(?:^|\/)reproducibility(?:\/|$)/i;
const REPRO_NAME_RE = /^reproducibility(?:\.(?:md|json|yaml|yml|txt))?$/i;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;

const FIG_REF_RE = /\b(Supplementary|Supp\.?|Extended\s+Data)?\s*(?:Figure|Fig\.?)\s*(S?\d+)[a-z]?\b/gi;
const TAB_REF_RE = /\b(Supplementary|Supp\.?)?\s*Table\s*(S?\d+)\b/gi;
const FIG_CAP_RE =
	/^\s*(?:#{1,6}\s+|\*{1,2}|_{1,2})?(Supplementary|Supp\.?|Extended\s+Data)?\s*(?:Figure|Fig\.?)\s*(S?\d+)\s*(?:\*{1,2}|_{1,2})?\s*[:.—–-]/gim;
const TAB_CAP_RE =
	/^\s*(?:#{1,6}\s+|\*{1,2}|_{1,2})?(Supplementary|Supp\.?)?\s*Table\s*(S?\d+)\s*(?:\*{1,2}|_{1,2})?\s*[:.—–-]/gim;
const MD_IMG_RE = /!\[([^\]]*)\]\(([^)]+)\)/g;
const LATEX_LABEL_RE = /\\label\{\s*(fig|tab)\s*:\s*(s?\d+)\s*\}/gi;
const FILE_FIG_RE = /(?:^|[^a-z0-9])(supp(?:lementary)?[_ .-]*)?fig(?:ure)?[_ .-]*?(s?\d+)(?:[^0-9]|$)/i;
const FILE_TAB_RE = /(?:^|[^a-z0-9])(supp(?:lementary)?[_ .-]*)?tab(?:le)?[_ .-]*?(s?\d+)(?:[^0-9]|$)/i;

function normalizeId(prefix: string | undefined, num: string): string {
	const clean = num.toUpperCase();
	if (clean.startsWith("S")) return clean;
	return prefix && /^supp/i.test(prefix) ? `S${clean}` : clean;
}

function isFigurePath(filePath: string): boolean {
	const ext = extname(filePath).toLowerCase();
	if (RASTER_EXTS.has(ext)) return true;
	const norm = filePath.replaceAll("\\", "/");
	return VECTOR_EXTS.has(ext) && (FIGURE_DIR_RE.test(norm) || FIGURE_NAME_RE.test(basename(filePath)));
}

function displayPath(filePath: string, cwd: string): string {
	const rel = relative(cwd, filePath).replaceAll("\\", "/");
	return rel && !rel.startsWith("..") ? rel : filePath;
}

async function resolveConfinedRealPath(targetPath: string, realCwd: string | null): Promise<string | null> {
	if (!realCwd) return null;
	try {
		const realTarget = await realpath(targetPath);
		return realTarget === realCwd || realTarget.startsWith(`${realCwd}${sep}`) ? realTarget : null;
	} catch {
		return null;
	}
}

async function listDirSafe(dir: string, realCwd: string | null): Promise<string[]> {
	const realDir = await resolveConfinedRealPath(dir, realCwd);
	if (!realDir) return [];
	try {
		return await readdir(realDir);
	} catch {
		return [];
	}
}

async function collectDirEntries(
	dirs: ReadonlySet<string>,
	realCwd: string | null,
): Promise<Map<string, string[]>> {
	const map = new Map<string, string[]>();
	for (const dir of dirs) {
		map.set(dir, await listDirSafe(dir, realCwd));
	}
	return map;
}

function collectIdsFromFileNames(names: Iterable<string>, figs: Set<string>, tabs: Set<string>): void {
	for (const name of names) {
		const fm = FILE_FIG_RE.exec(name);
		if (fm?.[2]) figs.add(normalizeId(fm[1], fm[2]));
		const tm = FILE_TAB_RE.exec(name);
		if (tm?.[2]) tabs.add(normalizeId(tm[1], tm[2]));
	}
}

function collectDefinedInText(text: string, figs: Set<string>, tabs: Set<string>): void {
	for (const m of text.matchAll(FIG_CAP_RE)) {
		if (m[2]) figs.add(normalizeId(m[1], m[2]));
	}
	for (const m of text.matchAll(TAB_CAP_RE)) {
		if (m[2]) tabs.add(normalizeId(m[1], m[2]));
	}
	for (const m of text.matchAll(MD_IMG_RE)) {
		const alt = m[1] ?? "";
		const target = basename(m[2] ?? "");
		for (const am of alt.matchAll(FIG_REF_RE)) {
			if (am[2]) figs.add(normalizeId(am[1], am[2]));
		}
		const fm = FILE_FIG_RE.exec(target);
		if (fm?.[2]) figs.add(normalizeId(fm[1], fm[2]));
	}
	for (const m of text.matchAll(LATEX_LABEL_RE)) {
		const kind = m[1]?.toLowerCase();
		const id = m[2]?.toUpperCase();
		if (kind === "fig" && id) figs.add(id);
		if (kind === "tab" && id) tabs.add(id);
	}
}

async function scanManuscriptRefs(
	manuscriptFiles: readonly string[],
	cwd: string,
	realCwd: string | null,
	knownFigs: ReadonlySet<string>,
	knownTabs: ReadonlySet<string>,
): Promise<DanglingReference[]> {
	const dangling: DanglingReference[] = [];
	for (const filePath of manuscriptFiles) {
		const realFile = await resolveConfinedRealPath(filePath, realCwd);
		if (!realFile) continue;
		const info = await stat(realFile).catch(() => null);
		if (!info?.isFile() || info.size > MAX_SCAN_BYTES) continue;
		const text = await readFile(realFile, "utf8").catch(() => "");
		if (!text) continue;
		const definedFigs = new Set(knownFigs);
		const definedTabs = new Set(knownTabs);
		collectDefinedInText(text, definedFigs, definedTabs);
		const seen = new Set<string>();
		const rel = displayPath(filePath, cwd);
		const pairs: Array<[RegExp, "figure" | "table", string, ReadonlySet<string>]> = [
			[FIG_REF_RE, "figure", "Figure", definedFigs],
			[TAB_REF_RE, "table", "Table", definedTabs],
		];
		for (const [re, kind, label, defined] of pairs) {
			for (const m of text.matchAll(re)) {
				if (!m[2]) continue;
				const id = normalizeId(m[1], m[2]);
				const ref = `${label} ${id}`;
				if (!defined.has(id) && !seen.has(ref)) {
					seen.add(ref);
					dangling.push({ file: rel, reference: ref, kind });
				}
			}
		}
	}
	return dangling;
}

function buildWarnings(audit: Omit<DeliveryAuditSummary, "warnings">): string[] {
	const warnings: string[] = [];
	if (audit.rasterFiguresWithoutVector.length > 0)
		warnings.push(
			`Raster figure(s) missing vector (.pdf/.svg) pair: ${audit.rasterFiguresWithoutVector.join(", ")}`,
		);
	if (!audit.hasSourceData) warnings.push("No Source Data file or folder found alongside deliverables");
	if (!audit.hasReproducibilityManifest)
		warnings.push("No reproducibility/ manifest found alongside deliverables");
	if (audit.danglingReferences.length > 0)
		warnings.push(
			`Dangling cross-reference(s): ${audit.danglingReferences.map((d) => `${d.file}:${d.reference}`).join(", ")}`,
		);
	return warnings;
}

/**
 * Preflight completeness audit for manuscript and figure deliverables.
 * Returns `undefined` when the delivery contains neither manuscript drafts nor figure assets.
 */
export async function runDeliveryPreflight(
	deliveredPaths: readonly string[],
	cwd: string,
): Promise<DeliveryAuditSummary | undefined> {
	const manuscriptText = deliveredPaths.filter((p) => MANUSCRIPT_TEXT_EXTS.has(extname(p).toLowerCase()));
	const hasManuscript =
		manuscriptText.length > 0 ||
		deliveredPaths.some((p) => MANUSCRIPT_BINARY_EXTS.has(extname(p).toLowerCase()));
	const rasterFiles = deliveredPaths.filter((p) => RASTER_EXTS.has(extname(p).toLowerCase()));
	const hasFigures = rasterFiles.length > 0 || deliveredPaths.some(isFigurePath);
	if (!hasManuscript && !hasFigures) return undefined;

	const realCwd = await realpath(cwd).catch(() => null);
	const dirsToScan = new Set<string>([cwd]);
	for (const p of deliveredPaths) dirsToScan.add(dirname(p));
	for (const sub of ["figures", "figs", "tables"]) dirsToScan.add(join(cwd, sub));
	const dirEntries = await collectDirEntries(dirsToScan, realCwd);

	const rasterFiguresWithoutVector: string[] = [];
	for (const raster of rasterFiles) {
		const dir = dirname(raster);
		const stem = basename(raster, extname(raster)).toLowerCase();
		const siblings = dirEntries.get(dir) ?? [];
		const hasVector = siblings.some((entry) => {
			const ext = extname(entry).toLowerCase();
			return VECTOR_EXTS.has(ext) && basename(entry, ext).toLowerCase() === stem;
		});
		if (!hasVector) rasterFiguresWithoutVector.push(displayPath(raster, cwd));
	}

	const allKnownNames = new Set<string>(deliveredPaths.map((p) => basename(p)));
	for (const entries of dirEntries.values()) {
		for (const entry of entries) allKnownNames.add(entry);
	}
	const hasSourceData =
		deliveredPaths.some((p) => SOURCE_DATA_RE.test(p.replaceAll("\\", "/"))) ||
		[...allKnownNames].some((name) => SOURCE_DATA_RE.test(name));
	const hasReproducibilityManifest =
		deliveredPaths.some((p) => REPRO_PATH_RE.test(p.replaceAll("\\", "/"))) ||
		[...allKnownNames].some((name) => REPRO_NAME_RE.test(name));

	const knownFigs = new Set<string>();
	const knownTabs = new Set<string>();
	collectIdsFromFileNames(allKnownNames, knownFigs, knownTabs);
	const danglingReferences = await scanManuscriptRefs(manuscriptText, cwd, realCwd, knownFigs, knownTabs);

	const scope: DeliveryAuditSummary["scope"] =
		hasManuscript && hasFigures ? "manuscript-and-figures" : hasFigures ? "figures" : "manuscript";
	const base = {
		scope,
		rasterFiguresWithoutVector,
		hasSourceData,
		hasReproducibilityManifest,
		danglingReferences,
	};
	return { ...base, warnings: buildWarnings(base) };
}
