import { hasControlChar } from "@gyoungwe/drone-contracts";
import type { DirectJobs } from "../../compute/direct-job";
import { isActiveJobState } from "../../services/compute-job-state";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";

export interface OpsDeleteJobResult {
	readonly deleted: boolean;
	readonly id: string;
}

export interface OpsClearFinishedJobsResult {
	readonly deletedCount: number;
	readonly deletedIds: string[];
}

function parseJobIdArg(raw: unknown): string {
	const candidate =
		typeof raw === "string"
			? raw
			: raw && typeof raw === "object" && !Array.isArray(raw) && "id" in raw
				? (raw as { id?: unknown }).id
				: undefined;
	if (
		typeof candidate !== "string" ||
		!candidate ||
		candidate.length > 256 ||
		hasControlChar(candidate) ||
		candidate.includes("/") ||
		candidate.includes("\\") ||
		candidate.includes("..")
	) {
		throw new NshHostError("INVALID_ARGS", "Invalid job id");
	}
	return candidate;
}

export function createJobDeleteOps(
	adapter: () => NonNullable<NshHostContext["backend"]["computeAdapter"]>,
	jobs: DirectJobs,
): Record<string, RpcHandler> {
	return {
		"ops.deleteJob": async (rawInput): Promise<OpsDeleteJobResult> => {
			const id = parseJobIdArg(rawInput);
			if (id.startsWith("direct-")) {
				const result = await jobs.deleteJob(id);
				if (result.activeState) {
					throw new NshHostError("INVALID_STATE", `Cannot delete ${result.activeState} job: ${id}`);
				}
				return { deleted: result.deleted, id };
			}
			const compute = adapter();
			const existing = await compute.getJob(id);
			if (!existing) return { deleted: false, id };
			if (isActiveJobState(existing.state)) {
				throw new NshHostError("INVALID_STATE", `Cannot delete ${existing.state} job: ${id}`);
			}
			if (!compute.deleteJob) {
				throw new NshHostError("SERVICE_UNAVAILABLE", "Compute adapter does not support job deletion");
			}
			const deleted = await compute.deleteJob(id);
			return { deleted, id };
		},
		"ops.clearFinishedJobs": async (): Promise<OpsClearFinishedJobsResult> => {
			const directIds = await jobs.clearFinished();
			const adapterIds: string[] = [];
			const compute = adapter();
			if (compute.deleteJob) {
				const listed = await compute.listJobs();
				for (const job of listed) {
					if (isActiveJobState(job.state)) continue;
					const removed = await compute.deleteJob(job.id);
					if (removed) adapterIds.push(job.id);
				}
			}
			const deletedIds = [...directIds, ...adapterIds];
			return { deletedCount: deletedIds.length, deletedIds };
		},
	};
}
