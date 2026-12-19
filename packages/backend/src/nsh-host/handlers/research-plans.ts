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
} from "@gyoungwe/drone-contracts/nsh-protocol";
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
const foldPath = (p: string): string =>
	process.platform === "win32" || process.platform === "darwin" ? p.normalize("NFC").toLowerCase() : p;
function extractRecordList(raw: unknown): Rec[] {
	const items = Array.isArray(raw) ? raw : Object.values(asRec(raw) ?? {});
	return items.flatMap((entry) => {
		const rec = asRec(entry);
		return rec ? [rec] : [];
	});
}

function groupByPlanId(raw: unknown): Map<string, Rec[]> {
	const grouped = new Map<string, Rec[]>();
	for (const rec of extractRecordList(raw)) {
		const planId = asStr(rec.planId ?? rec.plan_id);
		if (!planId) continue;
		const list = grouped.get(planId);
		if (list) list.push(rec);
		else grouped.set(planId, [rec]);
	}
	return grouped;
}

export function isInsideDir(root: string, target: string): boolean {
	const rel = relative(foldPath(root), foldPath(target));
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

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
	const canonicalBase = resolveSafeDir(agentDir);
	if (!canonicalBase) return null;
	const canonicalStore = resolveSafeDir(join(canonicalBase, "pi-bots"));
	return canonicalStore && isInsideDir(canonicalBase, canonicalStore) ? canonicalStore : null;
}

function resolveSafeStoreFile(agentDir: string, fileName: string): { path: string; dir: string } | null {
	const canonicalDir = resolveSafeStoreDir(agentDir);
	if (!canonicalDir) return null;
	const filePath = join(canonicalDir, fileName);
	const fileStat = lstatSync(filePath, { throwIfNoEntry: false });
	if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
	const canonicalFile = realpathSync(filePath);
	return isInsideDir(canonicalDir, canonicalFile) ? { path: canonicalFile, dir: canonicalDir } : null;
}

function inspectSqliteSidecars(
	dir: string,
	sqlitePath: string,
): { ok: true; hasWal: boolean } | { ok: false } {
	let hasWal = false;
	for (const suffix of ["-wal", "-shm"]) {
		const sidecar = `${sqlitePath}${suffix}`;
		const st = lstatSync(sidecar, { throwIfNoEntry: false });
		if (!st) continue;
		if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SQLITE_BYTES) return { ok: false };
		if (!isInsideDir(dir, realpathSync(sidecar))) return { ok: false };
		hasWal = true;
	}
	return { ok: true, hasWal };
}

function canonicalizeProjectDir(raw: unknown): string | null {
	if (typeof raw !== "string" || raw.includes("\0")) return null;
	const trimmed = raw.trim();
	if (!trimmed || !isAbsolute(trimmed)) return null;
	let cursor = resolve(trimmed);
	const tail: string[] = [];
	for (;;) {
		try {
			return foldPath(resolve(realpathSync(cursor), ...tail));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
			const parent = dirname(cursor);
			if (parent === cursor) return foldPath(resolve(trimmed));
			tail.unshift(basename(cursor));
			cursor = parent;
		}
	}
}

interface NormalizedPlanFilter {
	readonly planId?: string;
	readonly status?: string;
	readonly hasProjectFilter: boolean;
	readonly targetProject: string | null;
	readonly runsRoot: string | null;
	readonly canonicalCache: Map<string, string | null>;
}

function mapRawPlanStatus(raw: unknown): string {
	return raw === "active" || raw === "completed" || raw === "blocked" || raw === "failed"
		? raw
		: raw === "paused"
			? "blocked"
			: raw === "cancelled"
				? "failed"
				: "active";
}

function buildPlanFilter(input?: ResearchPlansListInput, planId?: string): NormalizedPlanFilter {
	const hasProjectFilter =
		input !== undefined && Object.hasOwn(input, "projectDir") && input.projectDir !== undefined;
	const rawProjectDir = typeof input?.projectDir === "string" ? input.projectDir : "";
	const targetProject = hasProjectFilter ? canonicalizeProjectDir(input?.projectDir) : null;
	const runsRoot =
		hasProjectFilter && targetProject ? resolveSafeDir(join(rawProjectDir, ".drone-runs")) : null;
	const status = asStr(input?.status);
	return {
		...(planId ? { planId } : {}),
		...(status ? { status } : {}),
		hasProjectFilter,
		targetProject,
		runsRoot,
		canonicalCache: new Map<string, string | null>(),
	};
}

function canonicalizeCached(raw: unknown, cache: Map<string, string | null>): string | null {
	if (typeof raw !== "string") return null;
	const hit = cache.get(raw);
	if (hit !== undefined) return hit;
	const resolved = canonicalizeProjectDir(raw);
	cache.set(raw, resolved);
	return resolved;
}

function matchesRawPlanRow(row: Rec, filter?: NormalizedPlanFilter): boolean {
	const planId = asStr(row.planId ?? row.plan_id);
	if (!planId) return false;
	if (!filter) return true;
	if (filter.hasProjectFilter && !filter.targetProject) return false;
	if (filter.planId && planId !== filter.planId) return false;
	if (filter.status && mapRawPlanStatus(row.status) !== filter.status) return false;
	if (filter.targetProject) {
		const rawProj = asStr(row.projectDir ?? row.project_dir);
		const planProject = rawProj ? canonicalizeCached(rawProj, filter.canonicalCache) : null;
		if (planProject) {
			if (planProject !== filter.targetProject) return false;
		} else {
			// Legacy pre-migration rows without project_dir: match only if <projectDir>/.drone-runs/<planId> exists safely.
			const runDir = filter.runsRoot ? resolveSafeDir(join(filter.runsRoot, planId)) : null;
			if (!filter.runsRoot || !runDir || !isInsideDir(filter.runsRoot, runDir)) return false;
		}
	}
	return true;
}

function buildPlansSelectQuery(
	filter: NormalizedPlanFilter | undefined,
): { sql: string; params: string[] } {
	const clauses: string[] = [];
	const params: string[] = [];
	if (filter?.planId) {
		clauses.push("plan_id = ?");
		params.push(filter.planId);
	}
	if (filter?.status === "active") {
		clauses.push("status NOT IN ('completed', 'blocked', 'paused', 'failed', 'cancelled')");
	} else if (filter?.status === "completed") {
		clauses.push("status = 'completed'");
	} else if (filter?.status === "blocked") {
		clauses.push("status IN ('blocked', 'paused')");
	} else if (filter?.status === "failed") {
		clauses.push("status IN ('failed', 'cancelled')");
	}
	const whereSql = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
	return {
		sql: `SELECT * FROM plans${whereSql} ORDER BY created_at ASC, plan_id ASC`,
		params,
	};
}

async function readPlansFromSqlite(
	filePath: string,
	dir: string,
	filter?: NormalizedPlanFilter,
): Promise<ResearchPlanSnapshot[]> {
	if (filter?.hasProjectFilter && !filter.targetProject) return [];
	if (lstatSync(filePath).size > MAX_SQLITE_BYTES) return [];
	const sidecars = inspectSqliteSidecars(dir, filePath);
	if (!sidecars.ok) return [];
	const { DatabaseSync } = await import("node:sqlite");
	const target = sidecars.hasWal
		? filePath
		: (() => {
				const uri = pathToFileURL(filePath);
				uri.search = "?mode=ro&immutable=1";
				return uri;
		  })();
	const db = new DatabaseSync(target, { readOnly: true, timeout: 1500 });
	try {
		const { sql, params } = buildPlansSelectQuery(filter);
		const matchedRows = (db.prepare(sql).all(...params) as Rec[]).filter((row) =>
			matchesRawPlanRow(row, filter),
		);
		if (matchedRows.length === 0) return [];
		const optionalTables = new Set(
			(
				db
					.prepare(
						"SELECT name FROM sqlite_master WHERE type='table' AND name IN ('swarm_members', 'swarm_board_posts')",
					)
					.all() as Rec[]
			)
				.map((r) => asStr(r.name))
				.filter((n): n is string => Boolean(n)),
		);
		const ticketStmt = db.prepare(
			"SELECT * FROM tickets WHERE plan_id = ? ORDER BY created_at ASC, ticket_id ASC",
		);
		const memberStmt = optionalTables.has("swarm_members")
			? db.prepare("SELECT * FROM swarm_members WHERE plan_id = ?")
			: null;
		const postStmt = optionalTables.has("swarm_board_posts")
			? db.prepare(
					"SELECT * FROM (SELECT * FROM swarm_board_posts WHERE plan_id = ? ORDER BY seq DESC LIMIT 500) ORDER BY seq ASC",
				)
			: null;
		return matchedRows.flatMap((row) => {
			const planId = asStr(row.plan_id);
			if (!planId) return [];
			const rawTickets = (ticketStmt.all(planId) as Rec[]).map(mergeSqliteTicketRow);
			const tickets = rawTickets.flatMap((tRow) => {
				const ticket = projectTicket(tRow);
				return ticket ? [ticket] : [];
			});
			const isolation = collectIsolationContext(tickets, rawTickets);
			const members = memberStmt
				? (memberStmt.all(planId) as Rec[])
						.flatMap((mRow) => {
							const member = projectSwarmMember(mergeSqliteMemberRow(mRow), isolation);
							return member ? [member] : [];
						})
						.sort((a, b) => a.spawnedAt.localeCompare(b.spawnedAt) || a.memberId.localeCompare(b.memberId))
				: [];
			const rawPosts = postStmt ? (postStmt.all(planId) as Rec[]).map(mergeSqliteBoardPostRow) : [];
			const { boardPosts, redactedBoardPostCount } = projectSwarmBoardPosts(rawPosts, tickets, isolation);
			const plan = projectPlan(row, tickets, "sqlite", { members, boardPosts, redactedBoardPostCount });
			return plan ? [plan] : [];
		});
	} finally {
		db.close();
	}
}

function readPlansFromJsonLedger(filePath: string, filter?: NormalizedPlanFilter): ResearchPlanSnapshot[] {
	if (filter?.hasProjectFilter && !filter.targetProject) return [];
	const fd = openSync(filePath, constants.O_RDONLY | OPEN_NOFOLLOW);
	let rawText: string;
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > MAX_LEDGER_JSON_BYTES) return [];
		rawText = readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
	const parsed = asRec(safeJsonParse(rawText));
	const rawPlans = asRec(parsed?.plans);
	if (!rawPlans) return [];
	const matchedEntries: { rec: Rec; planId: string }[] = [];
	const matchedIds = new Set<string>();
	for (const entry of Object.values(rawPlans)) {
		const rec = asRec(entry);
		const planId = asStr(rec?.planId ?? rec?.plan_id);
		if (!rec || !planId || !matchesRawPlanRow(rec, filter)) continue;
		matchedEntries.push({ rec, planId });
		matchedIds.add(planId);
	}
	if (matchedEntries.length === 0) return [];
	const ticketsByPlan = new Map<string, ResearchTicketSnapshot[]>();
	const rawTicketsByPlan = new Map<string, Rec[]>();
	for (const rec of extractRecordList(parsed?.tickets)) {
		const planId = asStr(rec.planId ?? rec.plan_id);
		if (!planId || !matchedIds.has(planId)) continue;
		rawTicketsByPlan.set(planId, [...(rawTicketsByPlan.get(planId) ?? []), rec]);
		const ticket = projectTicket(rec);
		if (ticket) ticketsByPlan.set(planId, [...(ticketsByPlan.get(planId) ?? []), ticket]);
	}
	const membersByPlan = groupByPlanId(parsed?.members);
	const postsByPlan = groupByPlanId(parsed?.boardPosts);
	return matchedEntries
		.flatMap(({ rec, planId }) => {
			const tickets = ticketsByPlan.get(planId) ?? [];
			const isolation = collectIsolationContext(tickets, rawTicketsByPlan.get(planId));
			const rawMembers = membersByPlan.get(planId) ?? extractRecordList(rec.members);
			const members = rawMembers
				.flatMap((m) => {
					const member = projectSwarmMember(m, isolation);
					return member ? [member] : [];
				})
				.sort((a, b) => a.spawnedAt.localeCompare(b.spawnedAt) || a.memberId.localeCompare(b.memberId));
			const rawPosts = postsByPlan.get(planId) ?? extractRecordList(rec.boardPosts);
			const { boardPosts, redactedBoardPostCount } = projectSwarmBoardPosts(rawPosts, tickets, isolation);
			const plan = projectPlan(rec, tickets, "jsonl", { members, boardPosts, redactedBoardPostCount });
			return plan ? [plan] : [];
		})
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.planId.localeCompare(b.planId));
}

export async function loadAllPlansChecked(
	agentDir: string,
	filter?: NormalizedPlanFilter,
): Promise<{ ok: true; plans: ResearchPlanSnapshot[] } | { ok: false }> {
	if (filter?.hasProjectFilter && !filter.targetProject) return { ok: true, plans: [] };
	const sqlite = resolveSafeStoreFile(agentDir, "plans.sqlite");
	if (sqlite) {
		try {
			return { ok: true, plans: await readPlansFromSqlite(sqlite.path, sqlite.dir, filter) };
		} catch {
			// Never fall through to a potentially stale plans-ledger.json when primary SQLite is busy.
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

export async function loadAllPlans(
	agentDir: string,
	filter?: NormalizedPlanFilter,
): Promise<ResearchPlanSnapshot[]> {
	const result = await loadAllPlansChecked(agentDir, filter);
	return result.ok ? result.plans : [];
}

export function createResearchPlanHandlers(
	ctx: NshHostContext,
	opts: ResearchPlanHandlerOptions = {},
): Record<string, RpcHandler> {
	return {
		"researchPlans.list": async (rawInput?: unknown): Promise<ResearchPlansListResult> => {
			const input = asRec(rawInput) as ResearchPlansListInput | null;
			const plans = opts.store
				? await opts.store.listPlans(input ?? undefined)
				: await loadAllPlans(ctx.agentDir, buildPlanFilter(input ?? undefined));
			return { plans };
		},
		"researchPlans.get": async (rawInput?: unknown): Promise<ResearchPlansGetResult> => {
			const rec = asRec(rawInput) as ResearchPlansGetInput | null;
			const planId = asStr(typeof rawInput === "string" ? rawInput : rec?.planId);
			if (!planId) throw new NshHostError("INVALID_ARGUMENT", "planId is required");
			if (opts.store) return { plan: await opts.store.getPlan(planId) };
			const plans = await loadAllPlans(ctx.agentDir, buildPlanFilter(undefined, planId));
			return { plan: plans[0] ?? null };
		},
	};
}
