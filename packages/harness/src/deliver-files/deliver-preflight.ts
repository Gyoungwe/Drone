import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import {
	type DeliveryDocProfile,
	MAX_SCAN_BYTES,
	resolveConfinedRealPath,
	resolveDeliveryProfile,
} from "./doc-profile.ts";

export interface DanglingReference {
	file: string;
	reference: string;
	kind: "figure" | "table";
}

export interface DeliveryAuditSummary {
	scope: "manuscript-and-figures" | "figures" | "manuscript";
	profile: DeliveryDocProfile;
	skippedChecks?: string[];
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
const FIG_REF_RE =
	/\b(Supplementary|Supp\.?|Extended[ \t]{1,8}Data)?[ \t]{0,8}(?:Figure|Fig\.?)[ \t]{0,8}(S?\d+)[a-z]?\b/gi;
const TAB_REF_RE = /\b(Supplementary|Supp\.?)?[ \t]{0,8}Table[ \t]{0,8}(S?\d+)\b/gi;
const FIG_CAP_RE =
	/^[ \t]{0,16}(?:#{1,6}[ \t]{1,8}|\*{1,2}|_{1,2})?(Supplementary|Supp\.?|Extended[ \t]{1,8}Data)?[ \t]{0,8}(?:Figure|Fig\.?)[ \t]{0,8}(S?\d+)[ \t]{0,8}(?:\*{1,2}|_{1,2})?[ \t]{0,8}[:.—–-]/gim;
const TAB_CAP_RE =
	/^[ \t]{0,16}(?:#{1,6}[ \t]{1,8}|\*{1,2}|_{1,2})?(Supplementary|Supp\.?)?[ \t]{0,8}Table[ \t]{0,8}(S?\d+)[ \t]{0,8}(?:\*{1,2}|_{1,2})?[ \t]{0,8}[:.—–-]/gim;
const MD_IMG_RE = /!\[([^\]\r\n]{0,500})\]\(([^)\r\n]{1,1024})\)/g;
const LATEX_LABEL_RE = /\\label\{[ \t]{0,8}(fig|tab)[ \t]{0,8}:[ \t]{0,8}(s?\d+)[ \t]{0,8}\}/gi;
const FILE_FIG_RE = /(?:^|[^a-z0-9])(supp(?:lementary)?[_ .-]*)?fig(?:ure)?[_ .-]*?(s?\d+)(?:[^0-9]|$)/i;
const FILE_TAB_RE = /(?:^|[^a-z0-9])(supp(?:lementary)?[_ .-]*)?tab(?:le)?[_ .-]*?(s?\d+)(?:[^0-9]|$)/i;
const PROSPECTIVE_LINE_RE =
	/拟绘制|拟生成|拟制作|拟构建|拟设计|拟增加|拟补充|计划绘制|计划生成|预期.{0,12}(?:figure|fig\.?|table)|\bplanned[ \t]{1,8}(?:figure|fig\.?|table)/i;
const EXTERNAL_URL_RE = /^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i;

function normalizeId(prefix: string | undefined, num: string): string {
	const clean = num.toUpperCase();
	return clean.startsWith("S") ? clean : prefix && /^supp/i.test(prefix) ? `S${clean}` : clean;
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

async function collectDirEntries(
	dirs: ReadonlySet<string>,
	realCwd: string | null,
): Promise<Map<string, string[]>> {
	const map = new Map<string, string[]>();
	for (const dir of dirs) {
		const realDir = await resolveConfinedRealPath(dir, realCwd);
		map.set(dir, realDir ? await readdir(realDir).catch(() => []) : []);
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
	for (const m of text.matchAll(FIG_CAP_RE)) if (m[2]) figs.add(normalizeId(m[1], m[2]));
	for (const m of text.matchAll(TAB_CAP_RE)) if (m[2]) tabs.add(normalizeId(m[1], m[2]));
	for (const m of text.matchAll(MD_IMG_RE)) {
		for (const am of (m[1] ?? "").matchAll(FIG_REF_RE)) if (am[2]) figs.add(normalizeId(am[1], am[2]));
		const fm = FILE_FIG_RE.exec(basename(m[2] ?? ""));
		if (fm?.[2]) figs.add(normalizeId(fm[1], fm[2]));
	}
	for (const m of text.matchAll(LATEX_LABEL_RE)) {
		const id = m[2]?.toUpperCase();
		if (id && m[1]?.toLowerCase() === "fig") figs.add(id);
		if (id && m[1]?.toLowerCase() === "tab") tabs.add(id);
	}
}

async function readConfinedText(filePath: string, realCwd: string | null): Promise<string> {
	const realFile = await resolveConfinedRealPath(filePath, realCwd);
	const info = realFile ? await stat(realFile).catch(() => null) : null;
	if (!realFile || !info?.isFile() || info.size > MAX_SCAN_BYTES) return "";
	return readFile(realFile, "utf8").catch(() => "");
}

function normalizeImageTarget(rawTarget: string): string | undefined {
	const t = rawTarget.trim();
	const raw = t.startsWith("<") ? t.slice(1, Math.max(1, t.indexOf(">"))) : (t.split(/\s+/, 1)[0] ?? "");
	const target = (raw.split(/[?#]/, 1)[0] ?? "").trim();
	if (!target || EXTERNAL_URL_RE.test(target)) return undefined;
	try {
		return decodeURIComponent(target);
	} catch {
		return target;
	}
}

async function scanBrokenMarkdownImages(
	manuscriptFiles: readonly string[],
	cwd: string,
	realCwd: string | null,
): Promise<DanglingReference[]> {
	const broken: DanglingReference[] = [];
	for (const filePath of manuscriptFiles) {
		const text = await readConfinedText(filePath, realCwd);
		const seen = new Set<string>();
		for (const m of text.matchAll(MD_IMG_RE)) {
			const target = normalizeImageTarget(m[2] ?? "");
			if (!target || seen.has(target)) continue;
			seen.add(target);
			const candidate = isAbsolute(target) ? resolve(target) : resolve(dirname(filePath), target);
			const realTarget = await resolveConfinedRealPath(candidate, realCwd);
			if (!(realTarget && (await stat(realTarget).catch(() => null))?.isFile()))
				broken.push({ file: displayPath(filePath, cwd), reference: target, kind: "figure" });
		}
	}
	return broken;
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
		const text = await readConfinedText(filePath, realCwd);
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
		for (const line of text.split(/\r?\n/)) {
			if (PROSPECTIVE_LINE_RE.test(line)) continue;
			for (const [re, kind, label, defined] of pairs) {
				for (const m of line.matchAll(re)) {
					const id = m[2] ? normalizeId(m[1], m[2]) : "";
					const ref = `${label} ${id}`;
					if (id && !defined.has(id) && !seen.has(ref)) {
						seen.add(ref);
						dangling.push({ file: rel, reference: ref, kind });
					}
				}
			}
		}
	}
	return dangling;
}

function findMissingVectors(rasters: readonly string[], entries: ReadonlyMap<string, string[]>, cwd: string) {
	return rasters
		.filter((r) => {
			const stem = basename(r, extname(r)).toLowerCase();
			return !(entries.get(dirname(r)) ?? []).some((e) => {
				const ext = extname(e).toLowerCase();
				return VECTOR_EXTS.has(ext) && basename(e, ext).toLowerCase() === stem;
			});
		})
		.map((r) => displayPath(r, cwd));
}

function buildWarnings(audit: Omit<DeliveryAuditSummary, "warnings">): string[] {
	const skipped = new Set(audit.skippedChecks ?? []);
	const missingVec = audit.rasterFiguresWithoutVector;
	const dangling = audit.danglingReferences;
	return [
		...(missingVec.length
			? [`Raster figure(s) missing vector (.pdf/.svg) pair: ${missingVec.join(", ")}`]
			: []),
		...(!skipped.has("sourceData") && !audit.hasSourceData
			? ["No Source Data file or folder found alongside deliverables"]
			: []),
		...(!skipped.has("reproducibilityManifest") && !audit.hasReproducibilityManifest
			? ["No reproducibility/ manifest found alongside deliverables"]
			: []),
		...(dangling.length
			? [`Dangling cross-reference(s): ${dangling.map((d) => `${d.file}:${d.reference}`).join(", ")}`]
			: []),
	];
}

export async function runDeliveryPreflight(
	deliveredPaths: readonly string[],
	cwd: string,
	options?: {
		docProfiles?: ReadonlyMap<string, DeliveryDocProfile> | Readonly<Record<string, DeliveryDocProfile>>;
	},
): Promise<DeliveryAuditSummary | undefined> {
	const manuscriptText = deliveredPaths.filter((p) => MANUSCRIPT_TEXT_EXTS.has(extname(p).toLowerCase()));
	const hasManuscript =
		manuscriptText.length > 0 ||
		deliveredPaths.some((p) => MANUSCRIPT_BINARY_EXTS.has(extname(p).toLowerCase()));
	const rasterFiles = deliveredPaths.filter((p) => RASTER_EXTS.has(extname(p).toLowerCase()));
	const hasFigures = rasterFiles.length > 0 || deliveredPaths.some(isFigurePath);
	if (!hasManuscript && !hasFigures) return undefined;

	const realCwd = await realpath(cwd).catch(() => null);
	const profile = await resolveDeliveryProfile({
		deliveredPaths,
		manuscriptText,
		hasManuscript,
		hasFigures,
		cwd,
		realCwd,
		explicitProfiles: options?.docProfiles,
	});
	const dirs = new Set([
		cwd,
		...deliveredPaths.map(dirname),
		join(cwd, "figures"),
		join(cwd, "figs"),
		join(cwd, "tables"),
	]);
	const dirEntries = await collectDirEntries(dirs, realCwd);
	const allKnownNames = new Set([
		...deliveredPaths.map((p) => basename(p)),
		...[...dirEntries.values()].flat(),
	]);
	const normPaths = deliveredPaths.map((p) => p.replaceAll("\\", "/"));
	const hasSourceData =
		normPaths.some((p) => SOURCE_DATA_RE.test(p)) || [...allKnownNames].some((n) => SOURCE_DATA_RE.test(n));
	const hasReproducibilityManifest =
		normPaths.some((p) => REPRO_PATH_RE.test(p)) || [...allKnownNames].some((n) => REPRO_NAME_RE.test(n));

	let skippedChecks: string[] | undefined;
	let danglingReferences: DanglingReference[] = [];
	if (profile === "empirical_manuscript" || profile === "empirical_report") {
		const knownFigs = new Set<string>();
		const knownTabs = new Set<string>();
		collectIdsFromFileNames(allKnownNames, knownFigs, knownTabs);
		danglingReferences = await scanManuscriptRefs(manuscriptText, cwd, realCwd, knownFigs, knownTabs);
	} else if (profile === "prospective_proposal") {
		skippedChecks = ["sourceData", "reproducibilityManifest", "danglingReferences"];
	} else {
		skippedChecks = ["sourceData", "reproducibilityManifest", "proseCrossReferences"];
		danglingReferences = await scanBrokenMarkdownImages(manuscriptText, cwd, realCwd);
	}
	const scope: DeliveryAuditSummary["scope"] =
		hasManuscript && hasFigures ? "manuscript-and-figures" : hasFigures ? "figures" : "manuscript";
	const base = {
		scope,
		profile,
		...(skippedChecks ? { skippedChecks } : {}),
		rasterFiguresWithoutVector: findMissingVectors(rasterFiles, dirEntries, cwd),
		hasSourceData,
		hasReproducibilityManifest,
		danglingReferences,
	};
	return { ...base, warnings: buildWarnings(base) };
}
