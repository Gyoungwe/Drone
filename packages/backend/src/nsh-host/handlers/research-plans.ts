import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
	ResearchArtifactDigestView,
	ResearchFrozenPlanRef,
	ResearchParamCardView,
	ResearchParamConventionDiff,
	ResearchParamExcerptPointer,
	ResearchPlanSnapshot,
	ResearchPlanStatus,
	ResearchPlanStorageBackend,
	ResearchPlansGetInput,
	ResearchPlansGetResult,
	ResearchPlansListInput,
	ResearchPlansListResult,
	ResearchTicketKind,
	ResearchTicketSnapshot,
	ResearchTicketStatus,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";

const MAX_LEDGER_JSON_BYTES = 16 * 1024 * 1024;
const UNSAFE_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_KINDS = new Set<ResearchTicketKind>([
	"task",
	"blind_review",
	"question",
	"param_card",
	"blocker",
]);
const VALID_STATUS = new Set<ResearchTicketStatus>([
	"pending",
	"ready",
	"claimed",
	"running",
	"parked",
	"done",
	"blocked",
	"invalidated",
	"failed",
]);

export interface ResearchPlansReadStore {
	listPlans(input?: ResearchPlansListInput): Promise<ResearchPlanSnapshot[]> | ResearchPlanSnapshot[];
	getPlan(planId: string): Promise<ResearchPlanSnapshot | null> | ResearchPlanSnapshot | null;
}
export interface ResearchPlanHandlerOptions {
	readonly store?: ResearchPlansReadStore;
}

type Rec = Record<string, unknown>;
const asRec = (v: unknown): Rec | null =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null;
const asStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const asNum = (v: unknown, fb = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fb);
const parseJsonSafe = (raw: string): unknown =>
	JSON.parse(raw, (k, v) => (UNSAFE_JSON_KEYS.has(k) ? undefined : v)) as unknown;

function isInsideDir(root: string, target: string): boolean {
	const fold = process.platform === "win32" || process.platform === "darwin";
	const rel = relative(fold ? root.toLowerCase() : root, fold ? target.toLowerCase() : target);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function resolveSafeStoreFile(agentDir: string, fileName: string): string | null {
	const base = resolve(agentDir);
	const baseStat = lstatSync(base, { throwIfNoEntry: false });
	if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) return null;
	const canonicalBase = realpathSync(base);
	const storeDir = join(canonicalBase, "pi-bots");
	const dirStat = lstatSync(storeDir, { throwIfNoEntry: false });
	if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
	const canonicalDir = realpathSync(storeDir);
	if (!isInsideDir(canonicalBase, canonicalDir)) return null;
	const filePath = join(canonicalDir, fileName);
	const fileStat = lstatSync(filePath, { throwIfNoEntry: false });
	if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
	const canonicalFile = realpathSync(filePath);
	return isInsideDir(canonicalDir, canonicalFile) ? canonicalFile : null;
}

const mapPlanStatus = (raw: unknown): ResearchPlanStatus =>
	raw === "active" || raw === "completed" || raw === "blocked" || raw === "failed"
		? raw
		: raw === "paused"
			? "blocked"
			: raw === "cancelled"
				? "failed"
				: "active";

function projectFrozenRef(raw: unknown): ResearchFrozenPlanRef | undefined {
	const rec = asRec(raw);
	const planId = asStr(rec?.planId);
	const planPath = asStr(rec?.planPath);
	const planSha256 = asStr(rec?.planSha256);
	return planId && planPath && planSha256 ? { planId, planPath, planSha256 } : undefined;
}

function projectParamValue(v: unknown): number | boolean | string | readonly string[] | undefined {
	if ((typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean" || typeof v === "string")
		return v;
	return Array.isArray(v) && v.every((x) => typeof x === "string") ? [...v] : undefined;
}

function projectParamExcerpt(raw: unknown): ResearchParamExcerptPointer | null {
	const ex = asRec(raw);
	const path = asStr(ex?.path ?? ex?.sourcePath);
	if (!path) return null;
	const lineStart = asNum(ex?.lineStart, 1);
	const note = asStr(ex?.note);
	return { path, lineStart, lineEnd: asNum(ex?.lineEnd, lineStart), ...(note ? { note } : {}) };
}

function projectParamCard(raw: unknown): ResearchParamCardView | undefined {
	const rec = asRec(raw);
	const cardId = asStr(rec?.cardId);
	const studyId = asStr(rec?.studyId);
	if (!cardId || !studyId || !rec) return undefined;
	const parameters: Record<string, number | boolean | string | readonly string[]> = {};
	const excerptPointers: ResearchParamExcerptPointer[] = [];
	const conventionDiffs: ResearchParamConventionDiff[] = [];
	if (Array.isArray(rec.parameters)) {
		for (const item of rec.parameters) {
			const e = asRec(item);
			const key = asStr(e?.name);
			const val = projectParamValue(e?.selectedValue ?? e?.paperValue);
			if (!key || val === undefined || !e) continue;
			parameters[key] = val;
			const ex = projectParamExcerpt(e.excerpt);
			if (ex) excerptPointers.push(ex);
			if (e.localConventionValue !== undefined) {
				conventionDiffs.push({
					key,
					paperValue: String(e.paperValue),
					localValue: String(e.localConventionValue),
					rationale: asStr(e.diffRationale) ?? asStr(e.diffReasonCode) ?? "convention_diff",
				});
			}
		}
	} else {
		for (const [k, v] of Object.entries(asRec(rec.parameters) ?? {})) {
			const pv = projectParamValue(v);
			if (pv !== undefined) parameters[k] = pv;
		}
		for (const item of Array.isArray(rec.excerptPointers) ? rec.excerptPointers : []) {
			const ex = projectParamExcerpt(item);
			if (ex) excerptPointers.push(ex);
		}
		for (const item of Array.isArray(rec.conventionDiffs) ? rec.conventionDiffs : []) {
			const d = asRec(item);
			const key = asStr(d?.key);
			if (key && d)
				conventionDiffs.push({
					key,
					paperValue: String(d.paperValue ?? ""),
					localValue: String(d.localValue ?? ""),
					rationale: asStr(d.rationale) ?? "",
				});
		}
	}
	const frozenPlanRef = projectFrozenRef(rec.frozenPlanRef);
	return {
		cardId,
		studyId,
		parameters,
		excerptPointers,
		...(conventionDiffs.length ? { conventionDiffs } : {}),
		...(frozenPlanRef ? { frozenPlanRef } : {}),
	};
}

function projectTicket(raw: Rec): ResearchTicketSnapshot | null {
	const id = asStr(raw.ticketId ?? raw.id);
	if (!id) return null;
	const kind: ResearchTicketKind = VALID_KINDS.has(raw.kind as ResearchTicketKind)
		? (raw.kind as ResearchTicketKind)
		: "task";
	const status: ResearchTicketStatus = VALID_STATUS.has(raw.status as ResearchTicketStatus)
		? (raw.status as ResearchTicketStatus)
		: "pending";
	const blindVisibility =
		raw.blindVisibility === "isolated" || raw.blind_visibility === "isolated" ? "isolated" : "revealed";
	const isolatedDraft = blindVisibility === "isolated" && status !== "done";
	const artifactDigests: ResearchArtifactDigestView[] =
		!isolatedDraft && Array.isArray(raw.artifactDigests)
			? raw.artifactDigests.flatMap((item) => {
					const r = asRec(item);
					const p = asStr(r?.path);
					const s = asStr(r?.sha256);
					return p && s ? [{ path: p, sha256: s }] : [];
				})
			: [];
	const assigneeBotId = asStr(raw.assigneeBotId ?? raw.botId);
	const childSessionId = asStr(raw.childSessionId);
	const operationId = asStr(raw.operationId);
	const retryReason = isolatedDraft ? undefined : asStr(raw.retryReason);
	const blockerReason = isolatedDraft ? undefined : asStr(raw.blockerReason);
	const pendingParamCard = isolatedDraft ? undefined : projectParamCard(raw.pendingParamCard);
	const frozenPlanRef = projectFrozenRef(raw.frozenPlanRef);
	return {
		id,
		title: asStr(raw.title) ?? id,
		kind,
		status,
		...(assigneeBotId ? { assigneeBotId } : {}),
		...(childSessionId ? { childSessionId } : {}),
		deps: Array.isArray(raw.deps) ? raw.deps.filter((d): d is string => typeof d === "string" && !!d) : [],
		artifactDigests,
		reworkRound: Math.max(0, Math.floor(asNum(raw.reworkRound ?? raw.rework_round, 0))),
		maxReworkRounds: Math.max(0, Math.floor(asNum(raw.maxReworkRounds ?? raw.max_rework_rounds, 2))),
		blindVisibility,
		tainted: Boolean(raw.tainted),
		taintSources: Array.isArray(raw.taintSources)
			? raw.taintSources.filter((s): s is string => typeof s === "string" && !!s)
			: [],
		...(operationId ? { operationId } : {}),
		...(retryReason ? { retryReason } : {}),
		...(blockerReason ? { blockerReason } : {}),
		...(pendingParamCard ? { pendingParamCard } : {}),
		...(frozenPlanRef ? { frozenPlanRef } : {}),
		updatedAt: asStr(raw.updatedAt ?? raw.updated_at) ?? new Date(0).toISOString(),
	};
}

function projectPlan(
	raw: Rec,
	tickets: ResearchTicketSnapshot[],
	storageBackend: ResearchPlanStorageBackend,
): ResearchPlanSnapshot | null {
	const planId = asStr(raw.planId ?? raw.plan_id);
	if (!planId) return null;
	const projectDir = asStr(raw.projectDir ?? raw.project_dir);
	return {
		planId,
		title: asStr(raw.title) ?? planId,
		...(projectDir ? { projectDir } : {}),
		status: mapPlanStatus(raw.status),
		storageBackend,
		rootBudgetUsed: Math.max(0, asNum(raw.rootBudgetUsed ?? raw.root_budget_used, 0)),
		rootBudgetLimit: Math.max(0, asNum(raw.rootBudgetLimit ?? raw.root_budget_limit, 0)),
		tickets,
		createdAt: asStr(raw.createdAt ?? raw.created_at) ?? new Date(0).toISOString(),
		updatedAt: asStr(raw.updatedAt ?? raw.updated_at) ?? new Date(0).toISOString(),
	};
}

async function readPlansFromSqlite(filePath: string): Promise<ResearchPlanSnapshot[]> {
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(filePath, { readOnly: true });
	try {
		const planRows = db.prepare("SELECT * FROM plans ORDER BY created_at ASC, plan_id ASC").all() as Rec[];
		const ticketStmt = db.prepare(
			"SELECT * FROM tickets WHERE plan_id = ? ORDER BY created_at ASC, ticket_id ASC",
		);
		return planRows.flatMap((row) => {
			const planId = asStr(row.plan_id);
			if (!planId) return [];
			const tickets = (ticketStmt.all(planId) as Rec[]).flatMap((tRow) => {
				const payload =
					typeof tRow.payload_json === "string" ? asRec(parseJsonSafe(tRow.payload_json)) : null;
				const ticket = projectTicket(payload ? { ...tRow, ...payload } : tRow);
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
	if (lstatSync(filePath).size > MAX_LEDGER_JSON_BYTES) return [];
	const parsed = asRec(parseJsonSafe(readFileSync(filePath, "utf8")));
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
	const sqlitePath = resolveSafeStoreFile(agentDir, "plans.sqlite");
	if (sqlitePath) {
		try {
			return await readPlansFromSqlite(sqlitePath);
		} catch {
			// Fall back to JSON ledger if sqlite is unreadable.
		}
	}
	const jsonPath = resolveSafeStoreFile(agentDir, "plans-ledger.json");
	if (!jsonPath) return [];
	try {
		return readPlansFromJsonLedger(jsonPath);
	} catch {
		return [];
	}
}

function filterPlans(plans: ResearchPlanSnapshot[], input?: ResearchPlansListInput): ResearchPlanSnapshot[] {
	const rawProject = asStr(input?.projectDir);
	const targetProject = rawProject ? resolve(rawProject) : undefined;
	const targetStatus = asStr(input?.status);
	return plans.filter((plan) => {
		if (targetStatus && plan.status !== targetStatus) return false;
		if (targetProject && (!plan.projectDir || resolve(plan.projectDir) !== targetProject)) return false;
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
