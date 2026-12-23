import { hasControlChar } from "@gyoungwe/drone-contracts";
import type { DirectJobs } from "../../compute/direct-job";
import {
	areSameProjectPaths,
	isAbsoluteProjectPath,
	normalizeLocalProjectDir,
} from "../../project/project-path";
import { mapSharedComputeJob } from "../events-bridge";
import {
	type ComputeJob,
	type NshHostContext,
	NshHostError,
	type OpsJobScopeOptions,
	type OpsListJobsFilter,
} from "../types";
import { readOnlyWorkspacePath } from "./workspace";

export function optionalSessionId(raw: unknown): string | undefined {
	if (raw === undefined || raw === null || raw === "") return undefined;
	if (typeof raw !== "string") throw new NshHostError("INVALID_ARGS", "Invalid sessionId");
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (hasControlChar(trimmed)) throw new NshHostError("INVALID_ARGS", "Invalid sessionId");
	return trimmed;
}

async function resolveExplicitProjectDir(ctx: NshHostContext, raw: unknown): Promise<string | undefined> {
	if (raw === undefined || raw === null || raw === "") return undefined;
	if (typeof raw !== "string" || hasControlChar(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid projectDir");
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (!isAbsoluteProjectPath(trimmed, process.platform) || trimmed.split(/[\\/]/).includes(".."))
		throw new NshHostError("INVALID_ARGS", "Invalid projectDir");
	return readOnlyWorkspacePath(ctx, trimmed);
}

export async function resolveDirectProjectScope(
	ctx: NshHostContext,
	rawSessionId: unknown,
	rawProjectDir: unknown,
): Promise<{ readonly sessionId?: string; readonly projectDir?: string }> {
	const sessionId = optionalSessionId(rawSessionId);
	if (sessionId) {
		const fromSession = await resolveSessionProjectDir(ctx, sessionId);
		if (fromSession) return { sessionId, projectDir: fromSession };
		if (ctx.backend.sessions) throw new NshHostError("NOT_FOUND", "Unknown session");
	}
	const projectDir = await resolveExplicitProjectDir(ctx, rawProjectDir);
	return { ...(sessionId ? { sessionId } : {}), ...(projectDir ? { projectDir } : {}) };
}

export async function assertDirectDraftScope(
	ctx: NshHostContext,
	jobs: DirectJobs,
	id: string,
	scope: string,
	rawOptions: unknown,
): Promise<{ readonly sessionId?: string; readonly projectDir?: string }> {
	if (
		rawOptions !== undefined &&
		rawOptions !== null &&
		(typeof rawOptions !== "object" || Array.isArray(rawOptions))
	)
		throw new NshHostError("INVALID_ARGS", "Invalid reviewDirect options");
	const opts = (rawOptions ?? {}) as { sessionId?: unknown; projectDir?: unknown };
	const callerScope = await resolveDirectProjectScope(ctx, opts.sessionId, opts.projectDir);
	const draft = jobs.getDraft(id, scope);
	if (!draft) return callerScope;
	const draftProjectDir = await resolveJobProjectDir(ctx, draft);
	if (draftProjectDir && callerScope.projectDir) {
		if (!(await areSameProjectPaths(draftProjectDir, callerScope.projectDir)))
			throw new NshHostError("FORBIDDEN", "Direct job draft does not belong to the requested project");
	} else if (
		draftProjectDir &&
		callerScope.sessionId &&
		draft.sessionId &&
		callerScope.sessionId !== draft.sessionId
	) {
		throw new NshHostError("FORBIDDEN", "Direct job draft does not belong to the requested session");
	}
	return {
		sessionId: draft.sessionId ?? callerScope.sessionId,
		projectDir: draftProjectDir ?? callerScope.projectDir,
	};
}

export async function resolveSessionProjectDir(
	ctx: NshHostContext,
	sessionId: string | undefined,
): Promise<string | undefined> {
	if (!sessionId) return undefined;
	const sessions = ctx.backend.sessions;
	if (!sessions) return undefined;
	const meta =
		(await sessions.findSessionMeta?.(sessionId).catch(() => undefined)) ??
		(await sessions.listAllSessions?.().catch(() => []))?.find((m) => m.sessionId === sessionId);
	return normalizeLocalProjectDir(meta?.cwd);
}

export async function resolveJobProjectDir(
	ctx: NshHostContext,
	job: { readonly projectDir?: string; readonly sessionId?: string },
): Promise<string | undefined> {
	return normalizeLocalProjectDir(job.projectDir) ?? (await resolveSessionProjectDir(ctx, job.sessionId));
}

function parseOptionalProjectOption(raw: unknown): {
	readonly hasFilter: boolean;
	readonly projectDir: string;
} {
	if (raw === undefined || raw === null) return { hasFilter: false, projectDir: "" };
	if (typeof raw !== "object" || Array.isArray(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid job scope options");
	const opts = raw as OpsJobScopeOptions;
	if (opts.projectDir === undefined) return { hasFilter: false, projectDir: "" };
	if (typeof opts.projectDir !== "string" || !isAbsoluteProjectPath(opts.projectDir, process.platform))
		throw new NshHostError("INVALID_ARGS", "Invalid projectDir");
	return { hasFilter: true, projectDir: opts.projectDir.trim() };
}

function parseListJobsFilter(raw: unknown): OpsListJobsFilter | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "object" || Array.isArray(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid listJobs filter");
	const input = raw as Record<string, unknown>;
	if (input.projectDir !== undefined && typeof input.projectDir !== "string")
		throw new NshHostError("INVALID_ARGS", "Invalid projectDir filter");
	if (input.sessionId !== undefined && typeof input.sessionId !== "string")
		throw new NshHostError("INVALID_ARGS", "Invalid sessionId filter");
	if (input.hostId !== undefined && typeof input.hostId !== "string")
		throw new NshHostError("INVALID_ARGS", "Invalid hostId filter");
	if (input.includeGlobal !== undefined && typeof input.includeGlobal !== "boolean")
		throw new NshHostError("INVALID_ARGS", "Invalid includeGlobal filter");
	return {
		...(input.projectDir !== undefined ? { projectDir: input.projectDir } : {}),
		...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
		...(input.hostId !== undefined ? { hostId: input.hostId } : {}),
		...(input.includeGlobal !== undefined ? { includeGlobal: input.includeGlobal } : {}),
	};
}

export async function assertJobBelongsToProject(
	ctx: NshHostContext,
	adapter: () => NonNullable<NshHostContext["backend"]["computeAdapter"]>,
	jobs: DirectJobs,
	jobId: string,
	rawOptions: unknown,
): Promise<void> {
	const scope = parseOptionalProjectOption(rawOptions);
	if (!scope.hasFilter) return;
	const found = jobId.startsWith("direct-")
		? (await jobs.list()).find((j) => j.id === jobId)
		: await adapter().getJob(jobId);
	if (!found) throw new NshHostError("NOT_FOUND", "Job not found");
	const jobProjectDir = await resolveJobProjectDir(ctx, found);
	if (!jobProjectDir || !(await areSameProjectPaths(jobProjectDir, scope.projectDir))) {
		throw new NshHostError("FORBIDDEN", "Job does not belong to the requested project");
	}
}

export async function listScopedJobs(
	ctx: NshHostContext,
	adapter: () => NonNullable<NshHostContext["backend"]["computeAdapter"]>,
	jobs: DirectJobs,
	rawFilter: unknown,
): Promise<ComputeJob[]> {
	const filter = parseListJobsFilter(rawFilter);
	const hasProjectFilter = filter !== undefined && filter.projectDir !== undefined;
	const targetProject = hasProjectFilter ? (filter.projectDir ?? "").trim() : "";
	if (hasProjectFilter && (!targetProject || targetProject.includes("\0"))) return [];
	const adapterFilter = filter
		? {
				...(filter.hostId ? { hostId: filter.hostId } : {}),
				...(filter.sessionId ? { sessionId: filter.sessionId } : {}),
			}
		: undefined;
	const [directList, schedList] = await Promise.all([
		jobs.list(),
		adapterFilter && Object.keys(adapterFilter).length > 0
			? adapter().listJobs(adapterFilter)
			: adapter().listJobs(),
	]);
	const combined: ComputeJob[] = [...directList, ...schedList.map(mapSharedComputeJob)];
	const enriched = await Promise.all(
		combined.map(async (job): Promise<ComputeJob> => {
			const projectDir = await resolveJobProjectDir(ctx, job);
			return projectDir && projectDir !== job.projectDir ? { ...job, projectDir } : job;
		}),
	);
	const keep = await Promise.all(
		enriched.map(async (job) => {
			if (filter?.hostId && job.hostId !== filter.hostId) return false;
			if (filter?.sessionId && job.sessionId !== filter.sessionId) return false;
			if (!hasProjectFilter) return true;
			if (!job.projectDir) return filter.includeGlobal === true;
			return areSameProjectPaths(job.projectDir, targetProject);
		}),
	);
	return enriched.filter((_, idx) => keep[idx]);
}
