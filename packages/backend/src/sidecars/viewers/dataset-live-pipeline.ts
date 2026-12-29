import * as fs from "node:fs";
import * as path from "node:path";
import { readBoundedFileSync } from "./citations-file-loader";
import { parsePaperIdsText } from "./dataset-file-loader";

export type PipelineStageKey = "search" | "retrieve" | "extract" | "validate";
export type PipelineStageStatus = "pending" | "running" | "complete" | "skipped" | "error";
export type DatasetLiveStatus = "working" | "waiting" | "idle" | "background" | "stalled" | "done" | "error";
type StageName = "Search" | "Retrieve" | "Extract" | "Validate";
export type DatasetLiveStage = {
	readonly name: StageName;
	readonly key: PipelineStageKey;
	readonly status: PipelineStageStatus;
	readonly done: number | null;
	readonly total: number | null;
	readonly unit: string | null;
};
export type DatasetLiveSummary = Readonly<
	Record<"startedAt" | "updatedAt" | "chip" | "lastAgentUpdateAt", string>
> &
	Readonly<Record<"revision" | "papersTotal", number>> & {
		readonly status: DatasetLiveStatus;
		readonly currentStage: PipelineStageKey | null;
		readonly stages: readonly DatasetLiveStage[];
		readonly counts: Readonly<Record<string, number>>;
		readonly dataMtime: number | null;
	};
export type LivePipelineSnapshotInput = Record<"startedAt" | "lastAgentUpdateAt", string> &
	Record<"revision" | "rowCount", number> & {
		scope: { projectCwd?: string; artifactDir?: string };
		agStatus: "idle" | "running" | "ready" | "error";
		inputsFile?: string;
		paperIds: readonly string[];
		cells: readonly [number, number];
		dataMtime: number | null;
		nowMs?: number;
	};

const EXTS = new Set([".pdf", ".xml", ".md", ".html", ".htm"]);
const CHIPS: Record<DatasetLiveStatus, string> = {
	working: "Working",
	waiting: "Waiting for you",
	idle: "Agent idle",
	background: "Subagents running",
	stalled: "Stalled",
	done: "Done",
	error: "Error",
};

function lsSafe(dir: string): readonly string[] {
	const st = fs.lstatSync(dir, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
	try {
		return fs.readdirSync(dir);
	} catch {
		return [];
	}
}

function lsSafeRel(root: string, segs: readonly string[]): readonly string[] {
	let cur = path.resolve(root);
	for (const seg of segs) {
		cur = path.join(cur, seg);
		const st = fs.lstatSync(cur, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
	}
	return lsSafe(cur);
}

function scanSignals(roots: readonly string[]) {
	const [ret, ext] = [new Set<string>(), new Set<string>()];
	let diskIds: string[] = [];
	let latestMs = 0;
	for (const raw of roots) {
		const root = path.resolve(raw);
		const pf = path.join(root, "paper_ids.txt");
		const pst = fs.lstatSync(pf, { throwIfNoEntry: false });
		if (pst?.isFile() && !pst.isSymbolicLink() && pst.size <= 10 * 1024 * 1024 && !diskIds.length) {
			try {
				diskIds = parsePaperIdsText(readBoundedFileSync(pf, 10 * 1024 * 1024).toString("utf8"));
				latestMs = Math.max(latestMs, pst.mtimeMs);
			} catch {
				// Ignore unreadable or concurrently swapped paper_ids.txt
			}
		}
		for (const segs of [["data", "downloads"], ["data"], ["papers"]] as const) {
			const baseDir = path.join(root, ...segs);
			for (const e of lsSafeRel(root, segs)) {
				const sub = path.join(baseDir, e);
				if (e === "downloads" || !lsSafe(sub).some((f) => EXTS.has(path.extname(f).toLowerCase()))) continue;
				ret.add(e.toLowerCase());
				latestMs = Math.max(latestMs, fs.lstatSync(sub, { throwIfNoEntry: false })?.mtimeMs ?? 0);
			}
		}
		for (const e of lsSafeRel(root, ["curation_outputs"])) {
			const p = path.join(root, "curation_outputs", e);
			const st = e.endsWith(".json") ? fs.lstatSync(p, { throwIfNoEntry: false }) : undefined;
			if (!st?.isFile() || st.isSymbolicLink()) continue;
			ext.add(e.slice(0, -5).toLowerCase());
			latestMs = Math.max(latestMs, st.mtimeMs);
		}
	}
	return { diskIds, ret: ret.size, ext: ext.size, latestMs };
}

const stg = (
	name: StageName,
	key: PipelineStageKey,
	status: PipelineStageStatus,
	done: number | null = null,
	total: number | null = null,
	unit: string | null = null,
): DatasetLiveStage => ({ name, key, status, done, total, unit });

function countSt(
	done: number,
	tot: number,
	bypass: boolean,
	run: boolean,
	prev: boolean,
): PipelineStageStatus {
	if (bypass) return "complete";
	if (done > 0) return tot > 0 && done >= tot ? "complete" : "running";
	return run && prev ? "running" : "pending";
}

function resolveStatus(agStatus: LivePipelineSnapshotInput["agStatus"], stalled: boolean): DatasetLiveStatus {
	if (agStatus === "error") return "error";
	if (agStatus === "ready") return "done";
	if (agStatus === "idle") return "idle";
	return stalled ? "stalled" : "working";
}

export function buildDatasetLivePipeline(i: LivePipelineSnapshotInput): DatasetLiveSummary {
	const { projectCwd, artifactDir } = i.scope;
	const roots = [projectCwd, artifactDir, artifactDir ? path.join(artifactDir, "scratch") : ""];
	const s = scanSignals(roots.filter((v): v is string => Boolean(v)));
	const papersTotal = Math.max(i.paperIds.length || s.diskIds.length, s.ret, s.ext);
	const [verifiedCells, totalCells] = i.cells;
	const pct = totalCells > 0 ? Math.round((verifiedCells / totalCells) * 100) : 0;
	const [isErr, isDone, isRun] = [i.agStatus === "error", i.agStatus === "ready", i.agStatus === "running"];
	let sSt: PipelineStageStatus = isRun ? "running" : "pending";
	if (i.paperIds.length || s.diskIds.length || i.inputsFile) sSt = "complete";
	else if (s.ret || s.ext || i.rowCount || isDone) sSt = "skipped";
	const rSt = countSt(s.ret, papersTotal, isDone || s.ext > 0 || i.rowCount > 0, isRun, sSt === "complete");
	const eSt = countSt(s.ext, papersTotal, isDone || i.rowCount > 0, isRun, rSt === "complete");
	const tot = papersTotal > 0 ? papersTotal : null;
	const rows = i.rowCount;
	const vSt: PipelineStageStatus = isDone ? "complete" : rows ? "running" : "pending";
	const stages: DatasetLiveStage[] = [
		stg("Search", "search", sSt),
		stg("Retrieve", "retrieve", rSt, s.ret || tot ? s.ret : null, tot, "papers"),
		stg("Extract", "extract", eSt, s.ext || tot ? s.ext : null, tot, "papers"),
		stg("Validate", "validate", vSt, rows ? pct : null, rows ? 100 : null, rows ? "%" : null),
	];
	let currentStage: PipelineStageKey | null = stages.find((st) => st.status === "running")?.key ?? null;
	if (isErr) {
		const idx = Math.max(
			0,
			stages.findIndex((st) => st.status === "running" || st.status === "pending"),
		);
		const target = stages[idx];
		if (target) {
			stages[idx] = { ...target, status: "error" };
			currentStage = target.key;
		}
	}
	const updMs = Math.max(
		Date.parse(i.startedAt) || 0,
		Date.parse(i.lastAgentUpdateAt) || 0,
		s.latestMs,
		i.dataMtime ?? 0,
	);
	const status = resolveStatus(i.agStatus, isRun && updMs > 0 && (i.nowMs ?? Date.now()) - updMs > 600_000);
	const updatedAt = updMs > 0 ? new Date(updMs).toISOString() : i.startedAt;
	const counts = {
		papersTotal,
		retrievedPapers: s.ret,
		extractedPapers: s.ext,
		rows,
		verifiedCells,
		totalCells,
		verifiedPercent: pct,
	};
	return Object.assign(
		{ revision: i.revision, startedAt: i.startedAt, updatedAt, status, chip: CHIPS[status] },
		{ currentStage: isDone ? null : currentStage, stages, counts, papersTotal },
		{ dataMtime: i.dataMtime, lastAgentUpdateAt: i.lastAgentUpdateAt },
	);
}
