import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { type Static, Type } from "typebox";
import { canonicalProjectId } from "../project-id";
import type { ComputeServicePort } from "../services/compute";
import type { ComputeHostAdapter } from "../services/compute-adapter";
import type { ToolDefinition } from "../session-engine/sdk";

const parameters = Type.Object(
	{
		v: Type.Literal(1),
		action: Type.Union([Type.Literal("submit"), Type.Literal("collect")]),
		provenance: Type.Optional(Type.Object({}, { additionalProperties: true })),
		rerun: Type.Optional(Type.Object({}, { additionalProperties: true })),
	},
	{ additionalProperties: false },
);

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** The recorded compute job behind a reproducible artifact of the caller's own project. */
function originalJobOf(provenance: unknown, projectId: string): { jobId: string; artifact: Json } {
	if (!isRecord(provenance) || provenance.reproducibility !== "reproducible")
		throw new Error("Artifact is not reproducible");
	const artifact = provenance.artifact;
	if (!isRecord(artifact) || !text(artifact.id) || !text(artifact.path) || !text(artifact.sha256))
		throw new Error("Artifact provenance requires id, path and sha256");
	const owner = text(artifact.projectId);
	if (!owner || canonicalProjectId(owner) !== projectId)
		throw new Error("Artifact does not belong to this project");
	const attempts = Array.isArray(provenance.attempts) ? provenance.attempts : [];
	const fromAttempt = attempts
		.map((attempt) =>
			isRecord(attempt) && isRecord(attempt.parameters) ? text(attempt.parameters.jobId) : undefined,
		)
		.find(Boolean);
	const jobId = fromAttempt ?? text(artifact.runId);
	if (!jobId) throw new Error("No recorded compute job is available for this artifact");
	return { jobId, artifact };
}

async function sha256(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled", "outcome-unknown"]);
const POLL_MS = 5_000;

async function waitForJob(compute: Pick<ComputeServicePort, "status">, jobId: string, signal?: AbortSignal) {
	for (;;) {
		signal?.throwIfAborted();
		const job = await compute.status(jobId);
		if (TERMINAL.has(job.status)) return job;
		await new Promise((done) => setTimeout(done, POLL_MS));
	}
}

/** Collect a finished rerun into the source artifact's project path and describe the new artifact. */
async function collect(
	compute: Pick<ComputeServicePort, "status" | "collect" | "getJob">,
	projectRoot: string,
	rerun: Json,
	signal?: AbortSignal,
): Promise<Json> {
	const jobId = text(rerun.jobId);
	const source = isRecord(rerun.artifact) ? rerun.artifact : undefined;
	if (!jobId || !source || !text(source.path)) return { v: 1, error: "Rerun record has no job or artifact" };
	const job = await waitForJob(compute, jobId, signal);
	if (job.status !== "succeeded") return { v: 1, error: `Compute job ended ${job.status}` };
	const path = String(source.path);
	const target = resolve(projectRoot, path);
	const part = relative(projectRoot, target);
	if (isAbsolute(part) || part.startsWith(`..${sep}`))
		return { v: 1, error: "Artifact path leaves the project" };
	await compute.collect(jobId, { targetDir: projectRoot, expected: [path] }, signal);
	const now = new Date().toISOString();
	return {
		v: 1,
		artifact: {
			...source,
			id: `artifact:${randomUUID()}`,
			path,
			bytes: (await stat(target)).size,
			sha256: await sha256(target),
			parentIds: [String(source.id)],
			runId: jobId,
			createdAt: now,
			updatedAt: now,
		},
	};
}

/** `compute_rerun` (pi-inquiry README "Rerun"); main sessions only, submission asks through compute approval. */
export function makeComputeRerunTool(
	compute: Pick<ComputeServicePort, "getJob" | "status" | "collect">,
	adapter: Pick<ComputeHostAdapter, "resubmitJob">,
): ToolDefinition {
	return {
		name: "compute_rerun",
		label: "Compute · rerun",
		description:
			"Resubmit or collect the recorded compute job behind an Inquiry artifact. Called by pi-inquiry.",
		exposure: "deferred",
		parameters,
		execute: async (_id, raw, signal, _update, ctx) => {
			const input = raw as Static<typeof parameters>;
			const projectId = canonicalProjectId(ctx.cwd);
			if (input.action === "collect") {
				const details = await collect(compute, ctx.cwd, (input.rerun ?? {}) as Json, signal);
				return { content: [{ type: "text", text: JSON.stringify(details) }], details };
			}
			const { jobId } = originalJobOf(input.provenance, projectId);
			const original = await compute.getJob(jobId);
			if (!original) throw new Error(`Compute job not found: ${jobId}`);
			if (canonicalProjectId(original.spec.workDir) !== projectId)
				throw new Error("Compute job does not belong to this project");
			if (typeof adapter.resubmitJob !== "function")
				throw new Error("Compute rerun submission is unavailable");
			const submitted = await adapter.resubmitJob(jobId);
			const details = { v: 1, jobId: submitted.id };
			return { content: [{ type: "text", text: JSON.stringify(details) }], details };
		},
	} as ToolDefinition;
}
