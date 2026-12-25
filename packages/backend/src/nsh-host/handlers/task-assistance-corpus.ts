import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { DEFAULT_DECISION_POINTS, type DecisionPointsConfig } from "@drone/shared";
import { atomicWriteFile } from "../../atomic-write";
import { droneDir } from "../../storage/drone-dir";
import { detachString, forEachJsonlLine } from "../../storage/jsonl-stream";
import {
	type FastBrainCorpusClearResult,
	type FastBrainCorpusExportMode,
	type FastBrainCorpusExportResult,
	type FastBrainCorpusStats,
	type FastBrainDecisionPoint,
	type FastBrainDecisionPointKey,
	type NshHostContext,
	NshHostError,
} from "../types";
import { assertNoSymlinkAncestors, assertNotProtectedDir, isWithinDirectory } from "./settings-guards";

const DECISION_POINT_META: ReadonlyArray<{
	readonly key: FastBrainDecisionPointKey;
	readonly labelZh: string;
	readonly labelEn: string;
}> = [
	{ key: "catalogClassify", labelZh: "目录归类", labelEn: "Catalog classification" },
	{ key: "turnRouting", labelZh: "回合路由", labelEn: "Turn routing" },
	{ key: "routineScreening", labelZh: "常规筛选", labelEn: "Routine screening" },
	{ key: "recallGate", labelZh: "召回门控", labelEn: "Recall gate" },
	{ key: "recallRerank", labelZh: "召回重排", labelEn: "Recall rerank" },
	{ key: "memoryWriteGate", labelZh: "记忆与知识写入门控", labelEn: "Memory & knowledge write gate" },
];
const DECISION_POINT_KEYS = new Set<string>(DECISION_POINT_META.map((m) => m.key));

export interface LocalDecisionModelFile {
	points?: Partial<DecisionPointsConfig>;
	corpusCaptureEnabled?: boolean;
}

export const decisionModelFilePath = (agentDir: string) => join(droneDir(agentDir), "decision-model.json");
export const decisionCorpusDir = (agentDir: string) => join(droneDir(agentDir), "decision-corpus");

export function buildDecisionPoints(raw?: Partial<DecisionPointsConfig>): FastBrainDecisionPoint[] {
	return DECISION_POINT_META.map((m) => ({
		key: m.key,
		label: `${m.labelZh} (${m.labelEn})`,
		labelZh: m.labelZh,
		labelEn: m.labelEn,
		enabled: raw?.[m.key] ?? DEFAULT_DECISION_POINTS[m.key],
	}));
}

export function validatePointsPatch(raw: unknown): Partial<DecisionPointsConfig> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new NshHostError("INVALID_ARGS", "Invalid decision points patch");
	}
	const out: Partial<DecisionPointsConfig> = {};
	for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
		if (!DECISION_POINT_KEYS.has(key) || typeof val !== "boolean") {
			throw new NshHostError("INVALID_ARGS", `Invalid decision point setting: ${key}`);
		}
		out[key as FastBrainDecisionPointKey] = val;
	}
	return out;
}

export async function readLocalDecisionModel(agentDir: string): Promise<LocalDecisionModelFile> {
	const file = decisionModelFilePath(agentDir);
	try {
		const info = await lstat(file);
		if (info.isSymbolicLink() || !info.isFile()) return {};
		const parsed = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
		return {
			points:
				parsed.points && typeof parsed.points === "object" && !Array.isArray(parsed.points)
					? (parsed.points as Partial<DecisionPointsConfig>)
					: undefined,
			corpusCaptureEnabled:
				typeof parsed.corpusCaptureEnabled === "boolean" ? parsed.corpusCaptureEnabled : undefined,
		};
	} catch {
		return {};
	}
}

export async function writeLocalDecisionModel(
	agentDir: string,
	patch: LocalDecisionModelFile,
): Promise<void> {
	const file = decisionModelFilePath(agentDir);
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	let existing: Record<string, unknown> = {};
	try {
		existing = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
	} catch {
		existing = {};
	}
	const mergedPoints: DecisionPointsConfig = {
		...DEFAULT_DECISION_POINTS,
		...(existing.points && typeof existing.points === "object" ? existing.points : {}),
		...(patch.points ?? {}),
	};
	const next = {
		...existing,
		points: mergedPoints,
		corpusCaptureEnabled:
			patch.corpusCaptureEnabled ??
			(typeof existing.corpusCaptureEnabled === "boolean" ? existing.corpusCaptureEnabled : false),
	};
	await atomicWriteFile(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
}

export async function scanLocalCorpusStats(corpusDir: string): Promise<FastBrainCorpusStats> {
	const byQuestion: Record<string, number> = {};
	let total = 0;
	let withTeacher = 0;
	let withOutcome = 0;
	const dirInfo = await lstat(corpusDir).catch(() => null);
	if (!dirInfo || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
		return { total: 0, withTeacher: 0, withOutcome: 0, byQuestion };
	}
	for (const name of await readdir(corpusDir).catch(() => [] as string[])) {
		if (!name.endsWith(".jsonl")) continue;
		const full = join(corpusDir, name);
		const info = await lstat(full).catch(() => null);
		if (!info || info.isSymbolicLink() || !info.isFile()) continue;
		const fallbackQuestion = name.replace(/\.jsonl$/, "");
		await forEachJsonlLine(full, (rawLine) => {
			const line = rawLine.trim();
			if (!line) return;
			try {
				const row = JSON.parse(line) as Record<string, unknown>;
				total += 1;
				const q = detachString(
					typeof row.question === "string" && row.question ? row.question : fallbackQuestion,
				);
				byQuestion[q] = (byQuestion[q] ?? 0) + 1;
				if (row.teacher !== undefined && row.teacher !== null) withTeacher += 1;
				if (row.outcome !== undefined && row.outcome !== null) withOutcome += 1;
			} catch {
				// Skip malformed JSONL line.
			}
		}).catch(() => undefined);
	}
	return { total, withTeacher, withOutcome, byQuestion };
}

async function resolveExportTargetPath(
	ctx: NshHostContext,
	mode: FastBrainCorpusExportMode,
	rawDest?: unknown,
): Promise<string> {
	if (rawDest !== undefined && rawDest !== null && rawDest !== "") {
		if (typeof rawDest !== "string" || !isAbsolute(rawDest.trim()) || rawDest.includes("\0")) {
			throw new NshHostError("INVALID_PATH", "Export path must be an absolute path");
		}
		const target = resolve(rawDest.trim());
		const parent = dirname(target);
		await assertNoSymlinkAncestors(target);
		let existingAncestor = parent;
		while (!existsSync(existingAncestor)) {
			const nextParent = dirname(existingAncestor);
			if (nextParent === existingAncestor) break;
			existingAncestor = nextParent;
		}
		const canonicalAncestor = await realpath(existingAncestor);
		const relativeTail = parent.slice(existingAncestor.length).replace(/^[\\/]+/, "");
		const projectedParent = relativeTail ? join(canonicalAncestor, relativeTail) : canonicalAncestor;
		assertNotProtectedDir(projectedParent);
		const canonicalAgent = existsSync(ctx.agentDir)
			? await realpath(ctx.agentDir).catch(() => resolve(ctx.agentDir))
			: resolve(ctx.agentDir);
		if (isWithinDirectory(projectedParent, canonicalAgent)) {
			throw new NshHostError("INVALID_PATH", "Export path inside private agent directory is not allowed");
		}
		await mkdir(parent, { recursive: true });
		await assertNoSymlinkAncestors(parent);
		const canonicalParent = await realpath(parent);
		assertNotProtectedDir(canonicalParent);
		if (isWithinDirectory(canonicalParent, canonicalAgent)) {
			throw new NshHostError("INVALID_PATH", "Export path inside private agent directory is not allowed");
		}
		const finalTarget = join(canonicalParent, target.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
		const leafStat = await lstat(finalTarget).catch(() => null);
		if (leafStat && (leafStat.isSymbolicLink() || !leafStat.isFile())) {
			throw new NshHostError("INVALID_PATH", "Export target must be a regular file");
		}
		return finalTarget;
	}
	const downloadsDir = join(homedir(), "Downloads");
	const baseDir = existsSync(downloadsDir) ? downloadsDir : ctx.defaultCwd;
	const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
	return join(baseDir, `drone-decision-corpus-${mode}-${stamp}.jsonl`);
}

function parseExportInput(rawInput?: unknown): { mode: FastBrainCorpusExportMode; rawDest?: unknown } {
	if (typeof rawInput === "string") {
		if (rawInput !== "clean-open" && rawInput !== "all") {
			throw new NshHostError("INVALID_ARGS", "Export mode must be clean-open or all");
		}
		return { mode: rawInput };
	}
	if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
		const obj = rawInput as { mode?: unknown; destPath?: unknown };
		if (obj.mode !== undefined && obj.mode !== "clean-open" && obj.mode !== "all") {
			throw new NshHostError("INVALID_ARGS", "Export mode must be clean-open or all");
		}
		return {
			mode: (obj.mode as FastBrainCorpusExportMode | undefined) ?? "clean-open",
			rawDest: obj.destPath,
		};
	}
	return { mode: "clean-open" };
}

export async function exportFastBrainCorpus(
	ctx: NshHostContext,
	rawInput?: unknown,
): Promise<FastBrainCorpusExportResult> {
	const { mode, rawDest } = parseExportInput(rawInput);
	const destPath = await resolveExportTargetPath(ctx, mode, rawDest);
	if (ctx.backend.decisionModel?.exportCorpus) {
		return ctx.backend.decisionModel.exportCorpus(mode, destPath);
	}
	const corpusDir = decisionCorpusDir(ctx.agentDir);
	const lines: string[] = [];
	const dirInfo = await lstat(corpusDir).catch(() => null);
	if (dirInfo && !dirInfo.isSymbolicLink() && dirInfo.isDirectory()) {
		for (const name of (await readdir(corpusDir)).sort()) {
			if (!name.endsWith(".jsonl")) continue;
			const full = join(corpusDir, name);
			const st = await lstat(full).catch(() => null);
			if (!st || st.isSymbolicLink() || !st.isFile()) continue;
			await forEachJsonlLine(full, (rawLine) => {
				const line = rawLine.trim();
				if (!line) return;
				try {
					const parsed = JSON.parse(line) as Record<string, unknown>;
					if (mode === "clean-open" && (parsed.private === true || parsed.redacted === false)) return;
					lines.push(JSON.stringify(parsed));
				} catch {
					// Skip malformed JSONL line.
				}
			});
		}
	}
	await atomicWriteFile(destPath, lines.length ? `${lines.join("\n")}\n` : "", { mode: 0o600 });
	return { canceled: false, path: destPath, count: lines.length, mode };
}

export async function clearFastBrainCorpus(ctx: NshHostContext): Promise<FastBrainCorpusClearResult> {
	let cleared = 0;
	if (ctx.backend.decisionModel?.clearCorpus) {
		cleared += (await ctx.backend.decisionModel.clearCorpus()).cleared;
	}
	const corpusDir = decisionCorpusDir(ctx.agentDir);
	const dirInfo = await lstat(corpusDir).catch(() => null);
	if (dirInfo && !dirInfo.isSymbolicLink() && dirInfo.isDirectory()) {
		const canonicalRoot = await realpath(corpusDir);
		for (const name of await readdir(canonicalRoot)) {
			if (!name.endsWith(".jsonl")) continue;
			const full = join(canonicalRoot, name);
			const st = await lstat(full).catch(() => null);
			if (!st || st.isSymbolicLink() || !st.isFile()) continue;
			const canonicalFile = await realpath(full);
			if (!canonicalFile.startsWith(`${canonicalRoot}${sep}`)) {
				throw new NshHostError("INVALID_PATH", "Corpus path escapes corpus directory");
			}
			await rm(canonicalFile, { force: true });
			cleared += 1;
		}
	}
	const corpusStats = ctx.backend.decisionModel?.getCorpusStats
		? await ctx.backend.decisionModel.getCorpusStats()
		: await scanLocalCorpusStats(corpusDir);
	return { cleared, corpusStats };
}
