import type { PermissionAnswer } from "@drone/shared";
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

function createComputeOps(ctx: NshHostContext): Record<string, RpcHandler> {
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
		"ops.testHost": async (rawId) => {
			const id = String(rawId ?? "");
			const start = Date.now();
			const probed = await adapter().probeHost(id);
			const ok = probed.health.status === "healthy";
			return { ok, latencyMs: Date.now() - start, message: probed.health.details ?? probed.health.status };
		},
		"ops.listJobs": async (): Promise<ComputeJob[]> => {
			const jobs = await adapter().listJobs();
			return jobs.map(mapSharedComputeJob);
		},
		"ops.cancelJob": async (rawId): Promise<ComputeJob> => {
			const id = String(rawId ?? "");
			if (!ctx.backend.computeAdapter)
				throw new NshHostError("SERVICE_UNAVAILABLE", "Compute adapter unavailable");
			await adapter().cancelJob(id);
			const updated = await adapter().getJob(id);
			if (updated) return mapSharedComputeJob(updated);
			throw new NshHostError("NOT_FOUND", "Job missing after cancellation");
		},
		"ops.getJobLog": async (rawId): Promise<string> => {
			const id = String(rawId ?? "");

			const chunk = await adapter().getLogs(id);
			return chunk.text ?? "";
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
