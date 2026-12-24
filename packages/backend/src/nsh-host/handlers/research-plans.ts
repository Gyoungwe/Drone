import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import type {
	ResearchPlanSnapshot,
	ResearchPlansGetInput,
	ResearchPlansGetResult,
	ResearchPlansListInput,
	ResearchPlansListResult,
	ScopedResearchPlanSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { loadPiBotsStoreSync } from "../../extensions/pi-bots-bridge";
import { foldProjectPath } from "../../project/project-path";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import { asRec, asStr } from "./research-plans-board-project";
import { adaptProjectedPlanBoard, mapPlanStatus } from "./research-plans-project";

export interface ResearchPlansReadStore {
	listPlans(input?: ResearchPlansListInput): Promise<ResearchPlanSnapshot[]> | ResearchPlanSnapshot[];
	getPlan(planId: string): Promise<ResearchPlanSnapshot | null> | ResearchPlanSnapshot | null;
}
export interface ResearchPlanHandlerOptions {
	readonly store?: ResearchPlansReadStore;
}

export const isInsideDir = (root: string, target: string): boolean => {
	const rel = relative(foldProjectPath(root), foldProjectPath(target));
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

function canonicalizeProjectDir(raw: unknown): string | null {
	if (typeof raw !== "string" || hasControlChar(raw)) return null;
	const store = loadPiBotsStoreSync();
	if (store) return store.canonicalizeProjectDirSync(raw);
	const trimmed = raw.trim();
	if (!trimmed || !isAbsolute(trimmed)) return null;
	let cur = resolve(trimmed);
	const tail: string[] = [];
	for (;;) {
		try {
			return foldProjectPath(resolve(realpathSync(cur), ...tail));
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") return null;
			const parent = dirname(cur);
			if (parent === cur) return foldProjectPath(resolve(trimmed));
			tail.unshift(basename(cur));
			cur = parent;
		}
	}
}

export interface PlanQueryFilter {
	readonly projectDir?: string;
	readonly status?: string;
	readonly planId?: string;
}

export async function loadAllPlansChecked(
	agentDir: string,
	filter?: PlanQueryFilter,
	extensionRoots?: readonly string[],
): Promise<{ ok: true; plans: ScopedResearchPlanSnapshot[] } | { ok: false }> {
	const store = loadPiBotsStoreSync(extensionRoots);
	if (!store) return { ok: true, plans: [] };
	const status = filter?.status ? mapPlanStatus(filter.status) : undefined;
	const res = store.listPlanBoardProjections(agentDir, {
		...(filter && Object.hasOwn(filter, "projectDir") ? { projectDir: filter.projectDir } : {}),
		...(status ? { status } : {}),
		...(filter?.planId ? { planId: filter.planId } : {}),
	});
	if (!res.ok) return { ok: false };
	const blind = store.readIsolatedBlindSessions(agentDir, {
		...(filter && Object.hasOwn(filter, "projectDir") ? { projectDir: filter.projectDir } : {}),
		...(filter?.planId ? { planIds: [filter.planId] } : {}),
	});
	if (!blind.ok) return { ok: false };
	return { ok: true, plans: res.plans.map((b) => adaptProjectedPlanBoard(b, blind)) };
}

export const loadAllPlans = async (
	agentDir: string,
	filter?: PlanQueryFilter,
	extensionRoots?: readonly string[],
): Promise<ScopedResearchPlanSnapshot[]> => {
	const r = await loadAllPlansChecked(agentDir, filter, extensionRoots);
	return r.ok ? r.plans : [];
};

function matchesExpectedProjectDir(plan: ResearchPlanSnapshot, expectedProjectDir: string): boolean {
	const target = canonicalizeProjectDir(expectedProjectDir);
	if (!target) return false;
	const planProj = plan.projectDir ? canonicalizeProjectDir(plan.projectDir) : null;
	if (planProj) return planProj === target;
	const runsRoot = resolveSafeDir(join(expectedProjectDir.trim(), ".drone-runs"));
	const runDir = runsRoot ? resolveSafeDir(join(runsRoot, plan.planId)) : null;
	return Boolean(runsRoot && runDir && dirname(runDir) === runsRoot);
}

export function createResearchPlanHandlers(
	ctx: NshHostContext,
	opts: ResearchPlanHandlerOptions = {},
): Record<string, RpcHandler> {
	return {
		"researchPlans.list": async (raw?: unknown): Promise<ResearchPlansListResult> => {
			const input = asRec(raw) as ResearchPlansListInput | null;
			if (opts.store) return { plans: await opts.store.listPlans(input ?? undefined) };
			const hasProject =
				input !== null && Object.hasOwn(input, "projectDir") && input.projectDir !== undefined;
			const status = asStr(input?.status);
			return {
				plans: await loadAllPlans(
					ctx.agentDir,
					{
						...(hasProject ? { projectDir: input.projectDir } : {}),
						...(status ? { status } : {}),
					},
					ctx.extensionRoots,
				),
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
			) {
				throw new NshHostError("INVALID_ARGUMENT", "expectedProjectDir must be an absolute path");
			}
			const expectedProjectDir = typeof rawExp === "string" ? rawExp : undefined;
			if (opts.store) {
				const plan = await opts.store.getPlan(planId);
				if (plan && expectedProjectDir && !matchesExpectedProjectDir(plan, expectedProjectDir)) {
					throw new NshHostError("FORBIDDEN", "Research plan does not belong to expectedProjectDir");
				}
				return { plan };
			}
			const store = loadPiBotsStoreSync(ctx.extensionRoots);
			if (!store) return { plan: null };
			const res = store.readPlanBoardProjection(ctx.agentDir, planId, {
				...(expectedProjectDir ? { expectedProjectDir } : {}),
			});
			if (res.projectMismatch) {
				throw new NshHostError("FORBIDDEN", "Research plan does not belong to expectedProjectDir");
			}
			if (!res.ok || !res.plan) return { plan: null };
			const blind = store.readIsolatedBlindSessions(ctx.agentDir, { planIds: [planId] });
			if (!blind.ok) return { plan: null };
			return { plan: adaptProjectedPlanBoard(res.plan, blind) };
		},
	};
}
