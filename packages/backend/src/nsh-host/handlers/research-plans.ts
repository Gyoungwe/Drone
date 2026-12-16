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
import { asRec, asStr, projectPlan, projectTicket, type Rec } from "./research-plans-project";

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
const realpathNative = (p: string): string =>
	typeof realpathSync.native === "function" ? realpathSync.native(p) : realpathSync(p);
const foldPath = (p: string): string =>
	process.platform === "win32" || process.platform === "darwin" ? p.normalize("NFC").toLowerCase() : p;

function isInsideDir(root: string, target: string): boolean {
	const rel = relative(foldPath(root), foldPath(target));
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function resolveSafeStoreFile(agentDir: string, fileName: string): { path: string; dir: string } | null {
	const base = resolve(agentDir);
	const baseStat = lstatSync(base, { throwIfNoEntry: false });
	if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) return null;
	const canonicalBase = realpathNative(base);
	const storeDir = join(canonicalBase, "pi-bots");
	const dirStat = lstatSync(storeDir, { throwIfNoEntry: false });
	if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
	const canonicalDir = realpathNative(storeDir);
	if (!isInsideDir(canonicalBase, canonicalDir)) return null;
	const filePath = join(canonicalDir, fileName);
	const fileStat = lstatSync(filePath, { throwIfNoEntry: false });
	if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
	const canonicalFile = realpathNative(filePath);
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
		if (!isInsideDir(dir, realpathNative(sidecar))) return { ok: false };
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
			return foldPath(resolve(realpathNative(cursor), ...tail));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
			const parent = dirname(cursor);
			if (parent === cursor) return foldPath(resolve(trimmed));
			tail.unshift(basename(cursor));
			cursor = parent;
		}
	}
}

async function readPlansFromSqlite(filePath: string, dir: string): Promise<ResearchPlanSnapshot[]> {
	if (lstatSync(filePath).size > MAX_SQLITE_BYTES) return [];
	const sidecars = inspectSqliteSidecars(dir, filePath);
	if (!sidecars.ok) return [];
	const { DatabaseSync } = await import("node:sqlite");
	const target = sidecars.hasWal ? filePath : `${pathToFileURL(filePath).href}?mode=ro&immutable=1`;
	const db = new DatabaseSync(target, { readOnly: true });
	try {
		const planRows = db.prepare("SELECT * FROM plans ORDER BY created_at ASC, plan_id ASC").all() as Rec[];
		const ticketStmt = db.prepare(
			"SELECT * FROM tickets WHERE plan_id = ? ORDER BY created_at ASC, ticket_id ASC",
		);
		return planRows.flatMap((row) => {
			const planId = asStr(row.plan_id);
			if (!planId) return [];
			const tickets = (ticketStmt.all(planId) as Rec[]).flatMap((tRow) => {
				let payload: Rec | null = null;
				if (typeof tRow.payload_json === "string") {
					try {
						payload = asRec(parseJsonSafe(tRow.payload_json));
					} catch {
						payload = null;
					}
				}
				const merged: Rec = {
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
				const ticket = projectTicket(merged);
				return ticket ? [ticket] : [];
			});
			const plan = projectPlan(row, tickets, "sqlite");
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
	for (const entry of Object.values(asRec(parsed?.tickets) ?? {})) {
		const rec = asRec(entry);
		const planId = asStr(rec?.planId);
		const ticket = rec && planId ? projectTicket(rec) : null;
		if (planId && ticket) ticketsByPlan.set(planId, [...(ticketsByPlan.get(planId) ?? []), ticket]);
	}
	return Object.values(rawPlans)
		.flatMap((entry) => {
			const rec = asRec(entry);
			const planId = asStr(rec?.planId);
			const plan = rec && planId ? projectPlan(rec, ticketsByPlan.get(planId) ?? [], "jsonl") : null;
			return plan ? [plan] : [];
		})
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.planId.localeCompare(b.planId));
}

async function loadAllPlans(agentDir: string): Promise<ResearchPlanSnapshot[]> {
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
