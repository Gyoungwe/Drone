import type { PermissionAnswer } from "@drone/shared";
import { DirectJobs, redactDirectOutput } from "../../compute/direct-job";
import { runRemote } from "../../compute/direct-remote";
import { mapSharedComputeJob } from "../events-bridge";
import {
	type ComputeHost,
	type ComputeJob,
	type NshHostContext,
	NshHostError,
	type PermissionDecision,
	type RpcHandler,
} from "../types";
import { createBotOps } from "./bots";
import { createProjectOps } from "./projects";

function mapPermissionDecision(decision: PermissionDecision): PermissionAnswer {
	if (decision === "deny") return "deny";
	if (decision === "always") return "allowAlways";
	if (decision === "session") return "allowSession";
	if (decision === "once") return "allow";
	throw new NshHostError("INVALID_ARGS", "Invalid permission decision");
}

const DIRECT_UI_SCOPE = "ops-ui";

function directOps(ctx: NshHostContext, jobs: DirectJobs): Record<string, RpcHandler> {
	const profile = async (id: unknown) => {
		const host = await ctx.backend.compute?.getHost(String(id));
		if (!host || host.host === "local") throw new NshHostError("INVALID_ARGS", "Remote host required");
		return host;
	};
	return {
		"ops.prepareDirect": async (id, input) => {
			if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("Invalid input");
			return jobs.prepare(await profile(id), input as Record<string, unknown>, DIRECT_UI_SCOPE);
		},
		"ops.reviewDirect": async (id, approve) =>
			approve === true
				? jobs.approve(String(id), DIRECT_UI_SCOPE)
				: jobs.discard(String(id), DIRECT_UI_SCOPE),
		"ops.getJobResult": async (id) => (await jobs.action(String(id), "result")).text,
		"ops.testHost": async (rawId, accepted) => {
			const id = String(rawId ?? "");
			const start = Date.now();
			if (id !== "local" && ctx.backend.compute) {
				const host = await profile(id);
				const reply = await runRemote(
					host,
					"probe",
					{},
					ctx.agentDir,
					typeof accepted === "string" ? accepted : undefined,
				);
				return {
					...reply,
					address: host.host,
					ok: !("fingerprint" in reply) && !("changed" in reply),
					latencyMs: Date.now() - start,
					message: "",
				};
			}
			const probed = await ctx.backend.computeAdapter?.probeHost(id);
			const ok = probed?.health.status === "healthy";
			return { ok, latencyMs: Date.now() - start, message: probed?.health.status };
		},
	};
}

function validateJobPageArgs(rawId: unknown, cursor: unknown): { id: string; offset?: string } {
	if (typeof rawId !== "string" || !rawId || rawId.length > 256 || /[\0\r\n]/u.test(rawId))
		throw new NshHostError("INVALID_ARGS", "Invalid job id");
	if (
		cursor !== undefined &&
		cursor !== null &&
		(typeof cursor !== "string" || cursor.length > 256 || /[\0\r\n]/u.test(cursor))
	)
		throw new NshHostError("INVALID_ARGS", "Invalid cursor");
	return { id: rawId, offset: typeof cursor === "string" ? cursor : undefined };
}

function createComputeOps(ctx: NshHostContext): Record<string, RpcHandler> {
	const jobs = ctx.backend.directJobs ?? new DirectJobs(ctx.agentDir, () => undefined);
	jobs.onUpdate = (job) => ctx.emitEvent({ type: "job_updated", job });
	ctx.onClose?.(() => jobs.close());
	const adapter = () => {
		if (!ctx.backend.computeAdapter) throw new NshHostError("SERVICE_UNAVAILABLE", "Compute unavailable");
		return ctx.backend.computeAdapter;
	};
	const mapHost = (h: {
		id: string;
		displayName: string;
		alias: string;
		kind: string;
		health: { status: string };
	}): ComputeHost => ({
		id: h.id,
		label: h.displayName || h.alias,
		address: h.alias,
		scheduler: h.kind === "scheduler" ? "slurm" : "ssh",
		online: h.health.status === "healthy" || h.health.status === "online",
		cpuUsage: 0,
		memUsage: 0,
	});

	return {
		"ops.listHosts": async (): Promise<ComputeHost[]> => {
			const hosts = await adapter().listHosts();
			return hosts.map(mapHost);
		},
		"ops.addHost": async (rawInput): Promise<ComputeHost> => {
			const input = (rawInput ?? {}) as { label?: string; address?: string; scheduler?: "slurm" | "ssh" };
			const label = String(input.label ?? "").trim();
			const address = String(input.address ?? "").trim();
			const scheduler = input.scheduler === "slurm" ? "slurm" : "ssh";
			if (!label || !/^[a-zA-Z0-9._-]{1,64}$/.test(address))
				throw new NshHostError("INVALID_ARGS", "Host label and address are required");
			const saved = await adapter().saveHost({
				alias: address,
				displayName: label,
				kind: scheduler === "slurm" ? "scheduler" : "ssh",
			});
			return mapHost(saved);
		},
		...directOps(ctx, jobs),
		"ops.listJobs": async (): Promise<ComputeJob[]> => {
			return [...(await jobs.list()), ...(await adapter().listJobs()).map(mapSharedComputeJob)];
		},
		"ops.cancelJob": async (rawId): Promise<ComputeJob> => {
			const id = String(rawId ?? "");
			if (id.startsWith("direct-")) return (await jobs.action(id, "cancel")).job;
			if (!ctx.backend.computeAdapter)
				throw new NshHostError("SERVICE_UNAVAILABLE", "Compute adapter unavailable");
			await adapter().cancelJob(id);
			const updated = await adapter().getJob(id);
			if (updated) return mapSharedComputeJob(updated);
			throw new NshHostError("NOT_FOUND", "Job missing after cancellation");
		},
		"ops.getJobPage": async (rawId, cursor) => {
			const { id, offset } = validateJobPageArgs(rawId, cursor);
			if (id.startsWith("direct-")) return jobs.page(id, offset);
			const chunk = await adapter().getLogs(id, offset);
			return {
				text: redactDirectOutput(chunk.text ?? "", 262144),
				cursor: chunk.cursor !== offset ? chunk.cursor : undefined,
			};
		},
		"ops.getJobLog": async (rawId): Promise<string> => {
			const id = String(rawId ?? "");
			if (id.startsWith("direct-")) return (await jobs.action(id, "log")).text;

			const chunk = await adapter().getLogs(id);
			return redactDirectOutput(chunk.text ?? "", 8192);
		},
	};
}

function createApprovalOps(ctx: NshHostContext): Record<string, RpcHandler> {
	return {
		"ops.approveAction": async (rawRequestId, rawDecision): Promise<void> => {
			const requestId = String(rawRequestId ?? "");
			const decision = String(rawDecision ?? "deny") as PermissionDecision;
			const answer = mapPermissionDecision(decision);
			const sessions = ctx.backend.sessions;
			const trust = sessions?.listPendingTrusts?.().find((t) => t.id === requestId);
			if (trust && sessions) {
				const index = trust.options.findIndex((o) => o.key === (decision === "always" ? "trust" : "deny"));
				if (index < 0 || !(decision === "deny" || decision === "always"))
					throw new NshHostError("INVALID_ARGS", "Project trust needs explicit always or deny");
				sessions.respondTrust(requestId, index);
				ctx.emitEvent({ type: "permission_resolved", requestId, decision });
				return;
			}
			if (!ctx.backend.approvals?.respond(requestId, answer))
				throw new NshHostError("NOT_FOUND", "Approval expired");
			ctx.emitEvent({ type: "permission_resolved", requestId, decision });
		},
	};
}

export function createOpsHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	return {
		...createBotOps(ctx),
		...createProjectOps(ctx),
		...createComputeOps(ctx),
		...createApprovalOps(ctx),
	};
}
