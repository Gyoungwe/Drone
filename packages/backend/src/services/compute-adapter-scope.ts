import type { JobRecord } from "@drone/compute";
import type { ComputeJob } from "@drone/shared";
import { areSameProjectPaths, normalizeLocalProjectDir } from "../project/project-path";
import { asRecord } from "./compute-job-state";

export interface JobProjectScopeFilter {
	readonly states?: readonly ComputeJob["state"][];
	readonly hostId?: string;
	readonly sessionId?: string;
	readonly projectDir?: string;
	readonly includeGlobal?: boolean;
	readonly limit?: number;
}

export function workflowLabel(job: JobRecord): string | undefined {
	const workflow = asRecord(asRecord(job).spec).workflow;
	const row = asRecord(workflow);
	if (typeof row.name === "string") return row.name;
	const modules = Array.isArray(row.modules) ? row.modules : [];
	const first = asRecord(modules[0]);
	return typeof first.name === "string" ? first.name : undefined;
}

export async function resolveRawJobProjectDir(
	job: JobRecord,
	resolveSessionCwd?: (sessionId: string) => Promise<string | undefined> | string | undefined,
): Promise<string | undefined> {
	const row = asRecord(job);
	const spec = asRecord(row.spec);
	const workDir =
		typeof spec.workDir === "string" && spec.workDir.trim()
			? normalizeLocalProjectDir(spec.workDir)
			: undefined;
	if (workDir) return workDir;
	if (typeof row.sessionId === "string" && row.sessionId && resolveSessionCwd) {
		const sessionCwd = await Promise.resolve(resolveSessionCwd(row.sessionId)).catch(() => undefined);
		return normalizeLocalProjectDir(sessionCwd);
	}
	return undefined;
}

export async function filterProjectedJobs(
	projected: readonly ComputeJob[],
	filter?: JobProjectScopeFilter,
): Promise<ComputeJob[]> {
	const states = filter?.states ? new Set(filter.states) : undefined;
	const hasProjectFilter = filter !== undefined && filter.projectDir !== undefined;
	const targetProject = hasProjectFilter ? (filter.projectDir ?? "").trim() : "";
	if (hasProjectFilter && (!targetProject || targetProject.includes("\0"))) return [];
	const matched = await Promise.all(
		projected.map(async (job) => {
			if (states && !states.has(job.state)) return false;
			if (filter?.hostId && job.hostId !== filter.hostId) return false;
			if (filter?.sessionId && job.sessionId !== filter.sessionId) return false;
			if (!hasProjectFilter) return true;
			if (!job.projectDir) return filter.includeGlobal === true;
			return areSameProjectPaths(job.projectDir, targetProject);
		}),
	);
	return projected.filter((_, idx) => matched[idx]).slice(0, Math.min(filter?.limit ?? 100, 100));
}
