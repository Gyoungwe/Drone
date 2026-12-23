import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type {
	ResearchPlanSnapshot,
	ResearchPlansGetInput,
	ResearchPlansGetResult,
	ResearchPlansListInput,
	ResearchPlansListResult,
	ResearchTicketSnapshot,
	ScopedResearchPlanSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { foldProjectPath } from "../../project/project-path";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import {
	asRec,
	asStr,
	collectIsolationContext,
	projectSwarmBoardPosts,
	projectSwarmMember,
	type Rec,
} from "./research-plans-board-project";
import {
	mapPlanStatus,
	mergeSqliteBoardPostRow,
	mergeSqliteMemberRow,
	mergeSqliteTicketRow,
	projectPlan,
	projectTicket,
} from "./research-plans-project";
import { safeJsonParse } from "./skills-fetch";

const MAX_LEDGER_JSON_BYTES = 16 * 1024 * 1024;
const MAX_SQLITE_BYTES = 64 * 1024 * 1024;
const OPEN_NOFOLLOW = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
export interface ResearchPlansReadStore {
	listPlans(input?: ResearchPlansListInput): Promise<ResearchPlanSnapshot[]> | ResearchPlanSnapshot[];
	getPlan(planId: string): Promise<ResearchPlanSnapshot | null> | ResearchPlanSnapshot | null;
}
export interface ResearchPlanHandlerOptions {
	readonly store?: ResearchPlansReadStore;
}
export const foldPlanPath = (p: string): string => foldProjectPath(p);
export const extractRecordList = (raw: unknown): Rec[] =>
	(Array.isArray(raw) ? raw : Object.values(asRec(raw) ?? {})).flatMap((e) => {
		const r = asRec(e);
		return r ? [r] : [];
	});
export const groupByPlanId = (raw: unknown): Map<string, Rec[]> => {
	const map = new Map<string, Rec[]>();
	for (const rec of extractRecordList(raw)) {
		const id = asStr(rec.planId ?? rec.plan_id);
		if (id) map.set(id, [...(map.get(id) ?? []), rec]);
	}
	return map;
};
export const isInsideDir = (root: string, target: string): boolean => {
	const rel = relative(foldPlanPath(root), foldPlanPath(target));
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};
export function resolveSafeDir(dirPath: string): string | null {
	const resolved = resolve(dirPath);
	const st = lstatSync(resolved, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
	try {
		return realpathSync(resolved);
	} catch {
		return null;
	}
}
export function resolveSafeStoreDir(agentDir: string): string | null {
	const base = resolveSafeDir(agentDir);
	const store = base ? resolveSafeDir(join(base, "pi-bots")) : null;
	return base && store && isInsideDir(base, store) ? store : null;
}
export function resolveSafeStoreFile(
	agentDir: string,
	fileName: string,
): { path: string; dir: string } | null {
	const dir = resolveSafeStoreDir(agentDir);
	if (!dir) return null;
	const file = join(dir, fileName);
	const st = lstatSync(file, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) return null;
	const real = realpathSync(file);
	return isInsideDir(dir, real) ? { path: real, dir } : null;
}
export function inspectSqliteSidecars(dir: string, sqlitePath: string): { ok: boolean; hasWal: boolean } {
	let hasWal = false;
	for (const suffix of ["-wal", "-shm"]) {
		const sidecar = `${sqlitePath}${suffix}`;
		const st = lstatSync(sidecar, { throwIfNoEntry: false });
		if (!st) continue;
		if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SQLITE_BYTES)
			return { ok: false, hasWal: false };
		if (!isInsideDir(dir, realpathSync(sidecar))) return { ok: false, hasWal: false };
		hasWal = true;
	}
	return { ok: true, hasWal };
}
export function canonicalizeProjectDir(raw: unknown): string | null {
	if (typeof raw !== "string" || raw.includes("\0")) return null;
	const trimmed = raw.trim();
	if (!trimmed || !isAbsolute(trimmed)) return null;
	let cur = resolve(trimmed);
	const tail: string[] = [];
	for (;;) {
		try {
			return foldPlanPath(resolve(realpathSync(cur), ...tail));
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") return null;
			const parent = dirname(cur);
			if (parent === cur) return foldPlanPath(resolve(trimmed));
			tail.unshift(basename(cur));
			cur = parent;
		}
	}
}
export interface NormalizedPlanFilter {
	readonly planId?: string;
	readonly status?: string;
	readonly hasProjectFilter: boolean;
	readonly targetProject: string | null;
	readonly runsRoot: string | null;
	readonly cache: Map<string, string | null>;
}
export function buildPlanFilter(input?: ResearchPlansListInput, planId?: string): NormalizedPlanFilter {
	const hasProjectFilter =
		input !== undefined && Object.hasOwn(input, "projectDir") && input.projectDir !== undefined;
	const rawProj = typeof input?.projectDir === "string" ? input.projectDir.trim() : "";
	const targetProject = hasProjectFilter ? canonicalizeProjectDir(input?.projectDir) : null;
	const runsRoot = hasProjectFilter && targetProject ? resolveSafeDir(join(rawProj, ".drone-runs")) : null;
	const status = asStr(input?.status);
	return {
		...(planId ? { planId } : {}),
		...(status ? { status } : {}),
		hasProjectFilter,
		targetProject,
		runsRoot,
		cache: new Map(),
	};
}
export function canonCached(raw: unknown, cache: Map<string, string | null>): string | null {
	if (typeof raw !== "string") return null;
	const hit = cache.get(raw);
	if (hit !== undefined) return hit;
	const val = canonicalizeProjectDir(raw);
	cache.set(raw, val);
	return val;
}
export function matchesPlanRow(row: Rec, filter?: NormalizedPlanFilter): boolean {
	const planId = asStr(row.planId ?? row.plan_id);
	if (!planId) return false;
	if (!filter) return true;
	if (filter.hasProjectFilter && !filter.targetProject) return false;
	if (filter.planId && planId !== filter.planId) return false;
	if (filter.status && mapPlanStatus(row.status) !== filter.status) return false;
	if (filter.targetProject) {
		const rawProj = asStr(row.projectDir ?? row.project_dir);
		const planProj = rawProj ? canonCached(rawProj, filter.cache) : null;
		if (planProj) return planProj === filter.targetProject;
		const runDir = filter.runsRoot ? resolveSafeDir(join(filter.runsRoot, planId)) : null;
		return Boolean(filter.runsRoot && runDir && dirname(runDir) === filter.runsRoot);
	}
	return true;
}
export const readPlanMeta = (row: Rec, projectDir?: string) => ({
	projectName: asStr(row.project_name ?? row.projectName) ?? (projectDir ? basename(projectDir) : undefined),
	sessionId: asStr(row.root_session_id ?? row.session_id ?? row.rootSessionId ?? row.sessionId),
});
const enrichPlan = (row: Rec, plan: ResearchPlanSnapshot): ScopedResearchPlanSnapshot => {
	const { projectName, sessionId } = readPlanMeta(row, plan.projectDir);
	return { ...plan, ...(projectName ? { projectName } : {}), ...(sessionId ? { sessionId } : {}) };
};
function buildPlansSelectQuery(filter?: NormalizedPlanFilter): { sql: string; params: string[] } {
	const clauses: string[] = [];
	const params: string[] = [];
	if (filter?.planId) {
		clauses.push("plan_id = ?");
		params.push(filter.planId);
	}
	if (filter?.status === "active")
		clauses.push("status NOT IN ('completed', 'blocked', 'paused', 'failed', 'cancelled')");
	else if (filter?.status === "completed") clauses.push("status = 'completed'");
	else if (filter?.status === "blocked") clauses.push("status IN ('blocked', 'paused')");
	else if (filter?.status === "failed") clauses.push("status IN ('failed', 'cancelled')");
	return {
		sql: `SELECT * FROM plans${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""} ORDER BY created_at ASC, plan_id ASC`,
		params,
	};
}
export async function openPlansSqlite(filePath: string, dir: string) {
	if (lstatSync(filePath).size > MAX_SQLITE_BYTES) return null;
	const sidecars = inspectSqliteSidecars(dir, filePath);
	if (!sidecars.ok) return null;
	const { DatabaseSync } = await import("node:sqlite");
	const uri = sidecars.hasWal
		? filePath
		: Object.assign(pathToFileURL(filePath), { search: "?mode=ro&immutable=1" });
	return new DatabaseSync(uri, { readOnly: true, timeout: 1500 });
}
async function readPlansFromSqlite(
	filePath: string,
	dir: string,
	filter?: NormalizedPlanFilter,
): Promise<ScopedResearchPlanSnapshot[]> {
	if (filter?.hasProjectFilter && !filter.targetProject) return [];
	const db = await openPlansSqlite(filePath, dir);
	if (!db) return [];
	try {
		const { sql, params } = buildPlansSelectQuery(filter);
		const rows = (db.prepare(sql).all(...params) as Rec[]).filter((r) => matchesPlanRow(r, filter));
		if (rows.length === 0) return [];
		const optTables = new Set(
			(
				db
					.prepare(
						"SELECT name FROM sqlite_master WHERE type='table' AND name IN ('swarm_members','swarm_board_posts')",
					)
					.all() as Rec[]
			).map((r) => asStr(r.name) ?? ""),
		);
		const tStmt = db.prepare(
			"SELECT * FROM tickets WHERE plan_id = ? ORDER BY created_at ASC, ticket_id ASC",
		);
		const mStmt = optTables.has("swarm_members")
			? db.prepare("SELECT * FROM swarm_members WHERE plan_id = ?")
			: null;
		const pStmt = optTables.has("swarm_board_posts")
			? db.prepare(
					"SELECT * FROM (SELECT * FROM swarm_board_posts WHERE plan_id = ? ORDER BY seq DESC LIMIT 500) ORDER BY seq ASC",
				)
			: null;
		return rows.flatMap((row) => {
			const planId = asStr(row.plan_id);
			if (!planId) return [];
			const rawT = (tStmt.all(planId) as Rec[]).map(mergeSqliteTicketRow);
			const tickets = rawT.flatMap((r) => {
				const t = projectTicket(r);
				return t ? [t] : [];
			});
			const iso = collectIsolationContext(tickets, rawT);
			const members = mStmt
				? (mStmt.all(planId) as Rec[])
						.flatMap((r) => {
							const m = projectSwarmMember(mergeSqliteMemberRow(r), iso);
							return m ? [m] : [];
						})
						.sort((a, b) => a.spawnedAt.localeCompare(b.spawnedAt) || a.memberId.localeCompare(b.memberId))
				: [];
			const posts = projectSwarmBoardPosts(
				pStmt ? (pStmt.all(planId) as Rec[]).map(mergeSqliteBoardPostRow) : [],
				tickets,
				iso,
			);
			const plan = projectPlan(row, tickets, "sqlite", { members, ...posts });
			return plan ? [enrichPlan(row, plan)] : [];
		});
	} finally {
		db.close();
	}
}
export function readPlansLedgerJson(filePath: string): Rec | null {
	const fd = openSync(filePath, constants.O_RDONLY | OPEN_NOFOLLOW);
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > MAX_LEDGER_JSON_BYTES) return null;
		return asRec(safeJsonParse(readFileSync(fd, "utf8")));
	} finally {
		closeSync(fd);
	}
}
function readPlansFromJsonLedger(
	filePath: string,
	filter?: NormalizedPlanFilter,
): ScopedResearchPlanSnapshot[] {
	if (filter?.hasProjectFilter && !filter.targetProject) return [];
	const parsed = readPlansLedgerJson(filePath);
	const rawPlans = asRec(parsed?.plans);
	if (!rawPlans) return [];
	const matched = Object.values(rawPlans).flatMap((e) => {
		const rec = asRec(e);
		const id = asStr(rec?.planId ?? rec?.plan_id);
		return rec && id && matchesPlanRow(rec, filter) ? [{ rec, id }] : [];
	});
	if (matched.length === 0) return [];
	const rawTickets = groupByPlanId(parsed?.tickets);
	const membersByPlan = groupByPlanId(parsed?.members);
	const postsByPlan = groupByPlanId(parsed?.boardPosts);
	return matched
		.flatMap(({ rec, id }) => {
			const rT = rawTickets.get(id) ?? [];
			const tickets = rT.flatMap((r) => {
				const t = projectTicket(r);
				return t ? [t] : [];
			}) as ResearchTicketSnapshot[];
			const iso = collectIsolationContext(tickets, rT);
			const members = (membersByPlan.get(id) ?? extractRecordList(rec.members))
				.flatMap((m) => {
					const pm = projectSwarmMember(m, iso);
					return pm ? [pm] : [];
				})
				.sort((a, b) => a.spawnedAt.localeCompare(b.spawnedAt) || a.memberId.localeCompare(b.memberId));
			const posts = projectSwarmBoardPosts(
				postsByPlan.get(id) ?? extractRecordList(rec.boardPosts),
				tickets,
				iso,
			);
			const plan = projectPlan(rec, tickets, "jsonl", { members, ...posts });
			return plan ? [enrichPlan(rec, plan)] : [];
		})
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.planId.localeCompare(b.planId));
}
export async function loadAllPlansChecked(
	agentDir: string,
	filter?: NormalizedPlanFilter,
): Promise<{ ok: true; plans: ScopedResearchPlanSnapshot[] } | { ok: false }> {
	if (filter?.hasProjectFilter && !filter.targetProject) return { ok: true, plans: [] };
	const sqlite = resolveSafeStoreFile(agentDir, "plans.sqlite");
	if (sqlite) {
		try {
			return { ok: true, plans: await readPlansFromSqlite(sqlite.path, sqlite.dir, filter) };
		} catch {
			return { ok: false };
		}
	}
	const json = resolveSafeStoreFile(agentDir, "plans-ledger.json");
	if (!json) return { ok: true, plans: [] };
	try {
		return { ok: true, plans: readPlansFromJsonLedger(json.path, filter) };
	} catch {
		return { ok: false };
	}
}
export const loadAllPlans = async (agentDir: string, filter?: NormalizedPlanFilter) => {
	const r = await loadAllPlansChecked(agentDir, filter);
	return r.ok ? r.plans : [];
};
export function createResearchPlanHandlers(
	ctx: NshHostContext,
	opts: ResearchPlanHandlerOptions = {},
): Record<string, RpcHandler> {
	return {
		"researchPlans.list": async (raw?: unknown): Promise<ResearchPlansListResult> => {
			const input = asRec(raw) as ResearchPlansListInput | null;
			return {
				plans: opts.store
					? await opts.store.listPlans(input ?? undefined)
					: await loadAllPlans(ctx.agentDir, buildPlanFilter(input ?? undefined)),
			};
		},
		"researchPlans.get": async (raw?: unknown, arg2?: unknown): Promise<ResearchPlansGetResult> => {
			const rec = asRec(raw) as (ResearchPlansGetInput & { expectedProjectDir?: unknown }) | null;
			const planId = asStr(typeof raw === "string" ? raw : rec?.planId);
			if (!planId) throw new NshHostError("INVALID_ARGUMENT", "planId is required");
			const rawExp = typeof raw === "string" ? arg2 : (rec?.expectedProjectDir ?? arg2);
			if (
				rawExp !== undefined &&
				rawExp !== null &&
				(typeof rawExp !== "string" || !canonicalizeProjectDir(rawExp))
			)
				throw new NshHostError("INVALID_ARGUMENT", "expectedProjectDir must be an absolute path");
			const plan = opts.store
				? await opts.store.getPlan(planId)
				: ((await loadAllPlans(ctx.agentDir, buildPlanFilter(undefined, planId)))[0] ?? null);
			if (!plan || rawExp === undefined || rawExp === null) return { plan };
			if (!matchesPlanRow(plan as unknown as Rec, buildPlanFilter({ projectDir: rawExp as string }, planId)))
				throw new NshHostError("FORBIDDEN", "Research plan does not belong to expectedProjectDir");
			return { plan };
		},
	};
}
