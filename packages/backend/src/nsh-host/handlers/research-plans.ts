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
	collectIsolatedTicketIds,
	projectPlan,
	projectSwarmBoardPosts,
	projectSwarmMember,
	projectTicket,
	type Rec,
} from "./research-plans-project";

const MAX_LEDGER_JSON_BYTES = 16 * 1024 * 1024;
const MAX_SQLITE_BYTES = 64 * 1024 * 1024;
const OPEN_NOFOLLOW = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
const UNSAFE_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface ResearchPlansReadStore {
	listPlans(input?: ResearchPlansListInput): Promise<ResearchPlanSnapshot[]> | ResearchPlanSnapshot[];
	getPlan(planId: string): Promise<ResearchPlanSnapshot | null> | ResearchPlanSnapshot | null;
}
export interface ResearchPlanHandlerOptions {
	readonly store?: ResearchPlansReadStore;
}

const parseJsonSafe = (raw: string): unknown =>
	JSON.parse(raw, (k, v) => (UNSAFE_JSON_KEYS.has(k) ? undefined : v)) as unknown;
const foldPath = (p: string): string =>
	process.platform === "win32" || process.platform === "darwin" ? p.normalize("NFC").toLowerCase() : p;

function parsePayloadJson(raw: unknown): Rec | null {
	if (typeof raw !== "string") return null;
	try {
		return asRec(parseJsonSafe(raw));
	} catch {
		return null;
	}
}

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

function mergeSqliteTicketRow(tRow: Rec): Rec {
	const payload = parsePayloadJson(tRow.payload_json);
	return {
		...(payload ?? {}),
		...tRow,
		ticketId: tRow.ticket_id ?? payload?.ticketId,
		kind: tRow.kind ?? payload?.kind,
		status: tRow.status ?? payload?.status,
		reworkRound: tRow.rework_round ?? payload?.reworkRound,
		maxReworkRounds: tRow.max_rework_rounds ?? payload?.maxReworkRounds,
		blindVisibility: tRow.blind_visibility ?? payload?.blindVisibility,
		tainted: tRow.tainted !== undefined ? Boolean(tRow.tainted) : Boolean(payload?.tainted),
		updatedAt: tRow.updated_at ?? payload?.updatedAt,
	};
}

function mergeSqliteMemberRow(mRow: Rec): Rec {
	const payload = parsePayloadJson(mRow.payload_json);
	return {
		...(payload ?? {}),
		...mRow,
		memberId: mRow.member_id ?? payload?.memberId,
		displayName: mRow.display_name ?? payload?.displayName,
		roleSummary: mRow.role_summary ?? payload?.roleSummary,
		brief: mRow.brief ?? payload?.brief,
		ephemeral: mRow.ephemeral !== undefined ? Boolean(mRow.ephemeral) : payload?.ephemeral,
		presetBotId: mRow.preset_bot_id ?? payload?.presetBotId,
		status: mRow.status ?? payload?.status,
		model: mRow.model ?? payload?.model,
		currentTicketId: mRow.current_ticket_id ?? payload?.currentTicketId,
		childSessionId: mRow.child_session_id ?? payload?.childSessionId,
		spawnedAt: mRow.spawned_at ?? payload?.spawnedAt,
		updatedAt: mRow.updated_at ?? payload?.updatedAt,
		stoppedAt: mRow.stopped_at ?? payload?.stoppedAt,
	};
}

function mergeSqliteBoardPostRow(pRow: Rec): Rec {
	const payload = parsePayloadJson(pRow.payload_json);
	let targetIds = payload?.targetIds;
	if (typeof pRow.target_ids_json === "string") {
		try {
			const parsed = parseJsonSafe(pRow.target_ids_json);
			if (Array.isArray(parsed)) targetIds = parsed;
		} catch {
			// Ignore malformed target_ids_json and fall back to payload targetIds.
		}
	}
	return {
		...(payload ?? {}),
		...pRow,
		seq: pRow.seq ?? payload?.seq,
		authorId: pRow.author_id ?? payload?.authorId,
		authorName: pRow.author_name ?? payload?.authorName,
		targetIds,
		kind: pRow.kind ?? payload?.kind,
		ticketId: pRow.ticket_id ?? payload?.ticketId,
		isolated:
			pRow.isolated === 1 || pRow.isolated === true || payload?.isolated === true || payload?.isolated === 1,
		text: pRow.text ?? payload?.text,
		createdAt: pRow.created_at ?? payload?.createdAt,
	};
}

async function readPlansFromSqlite(filePath: string, dir: string): Promise<ResearchPlanSnapshot[]> {
	if (lstatSync(filePath).size > MAX_SQLITE_BYTES) return [];
	const sidecars = inspectSqliteSidecars(dir, filePath);
	if (!sidecars.ok) return [];
	const { DatabaseSync } = await import("node:sqlite");
	const target = sidecars.hasWal ? filePath : `${pathToFileURL(filePath).href}?mode=ro&immutable=1`;
	const db = new DatabaseSync(target, { readOnly: true });
	try {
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
		const planRows = db.prepare("SELECT * FROM plans ORDER BY created_at ASC, plan_id ASC").all() as Rec[];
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
		return planRows.flatMap((row) => {
			const planId = asStr(row.plan_id);
			if (!planId) return [];
			const tickets = (ticketStmt.all(planId) as Rec[]).flatMap((tRow) => {
				const ticket = projectTicket(mergeSqliteTicketRow(tRow));
				return ticket ? [ticket] : [];
			});
			const isolatedTicketIds = collectIsolatedTicketIds(tickets);
			const members = memberStmt
				? (memberStmt.all(planId) as Rec[])
						.flatMap((mRow) => {
							const member = projectSwarmMember(mergeSqliteMemberRow(mRow), isolatedTicketIds);
							return member ? [member] : [];
						})
						.sort((a, b) => a.spawnedAt.localeCompare(b.spawnedAt) || a.memberId.localeCompare(b.memberId))
				: [];
			const rawPosts = postStmt ? (postStmt.all(planId) as Rec[]).map(mergeSqliteBoardPostRow) : [];
			const { boardPosts, redactedBoardPostCount } = projectSwarmBoardPosts(rawPosts, tickets);
			const plan = projectPlan(row, tickets, "sqlite", { members, boardPosts, redactedBoardPostCount });
			return plan ? [plan] : [];
		});
	} finally {
		db.close();
	}
}

function readPlansFromJsonLedger(filePath: string): ResearchPlanSnapshot[] {
	const fd = openSync(filePath, constants.O_RDONLY | OPEN_NOFOLLOW);
	let rawText: string;
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > MAX_LEDGER_JSON_BYTES) return [];
		rawText = readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
	const parsed = asRec(parseJsonSafe(rawText));
	const rawPlans = asRec(parsed?.plans);
	if (!rawPlans) return [];
	const ticketsByPlan = new Map<string, ResearchTicketSnapshot[]>();
	for (const rec of extractRecordList(parsed?.tickets)) {
		const planId = asStr(rec.planId ?? rec.plan_id);
		const ticket = planId ? projectTicket(rec) : null;
		if (planId && ticket) ticketsByPlan.set(planId, [...(ticketsByPlan.get(planId) ?? []), ticket]);
	}
	const membersByPlan = groupByPlanId(parsed?.members);
	const postsByPlan = groupByPlanId(parsed?.boardPosts);
	return Object.values(rawPlans)
		.flatMap((entry) => {
			const rec = asRec(entry);
			const planId = asStr(rec?.planId);
			if (!rec || !planId) return [];
			const tickets = ticketsByPlan.get(planId) ?? [];
			const isolatedTicketIds = collectIsolatedTicketIds(tickets);
			const rawMembers = membersByPlan.get(planId) ?? extractRecordList(rec.members);
			const members = rawMembers.flatMap((m) => {
				const member = projectSwarmMember(m, isolatedTicketIds);
				return member ? [member] : [];
			});
			const rawPosts = postsByPlan.get(planId) ?? extractRecordList(rec.boardPosts);
			const { boardPosts, redactedBoardPostCount } = projectSwarmBoardPosts(rawPosts, tickets);
			const plan = projectPlan(rec, tickets, "jsonl", { members, boardPosts, redactedBoardPostCount });
			return plan ? [plan] : [];
		})
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.planId.localeCompare(b.planId));
}

export async function loadAllPlans(agentDir: string): Promise<ResearchPlanSnapshot[]> {
	const sqlite = resolveSafeStoreFile(agentDir, "plans.sqlite");
	if (sqlite) {
		try {
			return await readPlansFromSqlite(sqlite.path, sqlite.dir);
		} catch {
			// Fall back to JSON ledger if sqlite is unreadable.
		}
	}
	const json = resolveSafeStoreFile(agentDir, "plans-ledger.json");
	if (!json) return [];
	try {
		return readPlansFromJsonLedger(json.path);
	} catch {
		return [];
	}
}

function filterPlans(plans: ResearchPlanSnapshot[], input?: ResearchPlansListInput): ResearchPlanSnapshot[] {
	const hasProjectFilter =
		input !== undefined && Object.hasOwn(input, "projectDir") && input.projectDir !== undefined;
	const targetProject = hasProjectFilter ? canonicalizeProjectDir(input.projectDir) : undefined;
	if (hasProjectFilter && !targetProject) return [];
	const targetStatus = asStr(input?.status);
	return plans.filter((plan) => {
		if (targetStatus && plan.status !== targetStatus) return false;
		if (targetProject) {
			const planProject = canonicalizeProjectDir(plan.projectDir);
			if (!planProject || planProject !== targetProject) return false;
		}
		return true;
	});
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
				: filterPlans(await loadAllPlans(ctx.agentDir), input ?? undefined);
			return { plans };
		},
		"researchPlans.get": async (rawInput?: unknown): Promise<ResearchPlansGetResult> => {
			const rec = asRec(rawInput) as ResearchPlansGetInput | null;
			const planId = asStr(typeof rawInput === "string" ? rawInput : rec?.planId);
			if (!planId) throw new NshHostError("INVALID_ARGUMENT", "planId is required");
			if (opts.store) return { plan: await opts.store.getPlan(planId) };
			const plans = await loadAllPlans(ctx.agentDir);
			return { plan: plans.find((p) => p.planId === planId) ?? null };
		},
	};
}
