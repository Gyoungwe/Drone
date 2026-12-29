import type { PermissionAnswer } from "@drone/shared";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import { DirectJobs, redactDirectOutput } from "../../compute/direct-job";
import { runRemote } from "../../compute/direct-remote";
import { createVaultCredentialProvider, hostNeedsSsh2 } from "../../compute/ssh-credential-provider";
import { mapSharedComputeJob } from "../events-bridge";
import { privateState } from "../state";
import {
	type ApproveActionOptionPayload,
	type ComputeHostAuthType,
	type ComputeJob,
	type NshHostContext,
	NshHostError,
	type PermissionDecision,
	type RpcHandler,
} from "../types";
import { createBotOps } from "./bots";
import { createHostCrudOps, isReservedLocal } from "./ops-hosts";
import { createJobDeleteOps } from "./ops-job-delete";
import {
	assertDirectDraftScope,
	assertJobBelongsToProject,
	listScopedJobs,
	resolveDirectProjectScope,
} from "./ops-job-scope";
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
		if (!host || isReservedLocal(host.host) || isReservedLocal(host.alias))
			throw new NshHostError("INVALID_ARGS", "Remote host required");
		return host;
	};
	return {
		"ops.prepareDirect": async (id, input) => {
			if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("Invalid input");
			const {
				sessionId: rawSessionId,
				projectDir: rawProjectDir,
				...rest
			} = input as Record<string, unknown>;
			const { sessionId, projectDir } = await resolveDirectProjectScope(ctx, rawSessionId, rawProjectDir);
			return jobs.prepare(
				await profile(id),
				{
					...rest,
					...(sessionId ? { sessionId } : {}),
					...(projectDir ? { projectDir } : {}),
				},
				DIRECT_UI_SCOPE,
			);
		},
		"ops.reviewDirect": async (id, approve, rawOptions) => {
			const draftId = String(id);
			const scope = await assertDirectDraftScope(ctx, jobs, draftId, DIRECT_UI_SCOPE, rawOptions);
			if (approve !== true) return jobs.discard(draftId, DIRECT_UI_SCOPE);
			return jobs.approve(draftId, DIRECT_UI_SCOPE, scope.sessionId, scope.projectDir);
		},
		"ops.testHost": async (rawId, accepted) => {
			const id = String(rawId ?? "");
			const start = Date.now();
			if (!isReservedLocal(id) && ctx.backend.compute) {
				const host = await profile(id);
				const authMap = await privateState<Record<string, ComputeHostAuthType>>(
					ctx,
					"compute-host-auth",
					() => ({}),
				)
					.read()
					.catch(() => ({}) as Record<string, ComputeHostAuthType>);
				const useSsh2 = await hostNeedsSsh2(
					host.alias,
					ctx.backend.extensionCredentials,
					authMap[host.alias],
				);
				const credentials = createVaultCredentialProvider(ctx.backend.extensionCredentials);
				const reply = await runRemote(
					host,
					"probe",
					{},
					ctx.agentDir,
					typeof accepted === "string" ? accepted : undefined,
					{ credentials, useSsh2 },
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
	if (typeof rawId !== "string" || !rawId || rawId.length > 256 || hasControlChar(rawId))
		throw new NshHostError("INVALID_ARGS", "Invalid job id");
	if (
		cursor !== undefined &&
		cursor !== null &&
		(typeof cursor !== "string" || cursor.length > 256 || hasControlChar(cursor))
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
	return {
		...createHostCrudOps(ctx, adapter, jobs),
		...directOps(ctx, jobs),
		...createJobDeleteOps(adapter, jobs),
		"ops.listJobs": (rawFilter): Promise<ComputeJob[]> => listScopedJobs(ctx, adapter, jobs, rawFilter),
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
		"ops.getJobPage": async (rawId, cursor, rawOptions) => {
			const { id, offset } = validateJobPageArgs(rawId, cursor);
			await assertJobBelongsToProject(ctx, adapter, jobs, id, rawOptions);
			if (id.startsWith("direct-")) return jobs.page(id, offset);
			const chunk = await adapter().getLogs(id, offset);
			return {
				text: redactDirectOutput(chunk.text ?? "", 262144),
				cursor: chunk.cursor !== offset ? chunk.cursor : undefined,
			};
		},
		"ops.getJobResult": async (rawId, rawOptions): Promise<string> => {
			const id = String(rawId ?? "");
			await assertJobBelongsToProject(ctx, adapter, jobs, id, rawOptions);
			return (await jobs.action(id, "result")).text;
		},
		"ops.getJobLog": async (rawId, rawOptions): Promise<string> => {
			const id = String(rawId ?? "");
			await assertJobBelongsToProject(ctx, adapter, jobs, id, rawOptions);
			if (id.startsWith("direct-")) return (await jobs.action(id, "log")).text;
			const chunk = await adapter().getLogs(id);
			return redactDirectOutput(chunk.text ?? "", 8192);
		},
	};
}

function parseContextualOptionPayload(raw: unknown): ApproveActionOptionPayload | null {
	if (raw === undefined || typeof raw === "string") return null;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new NshHostError("INVALID_ARGS", "Invalid permission decision");
	}
	const rec = raw as Record<string, unknown>;
	if (
		typeof rec.optionId !== "string" ||
		!rec.optionId.trim() ||
		rec.optionId.length > 128 ||
		hasControlChar(rec.optionId)
	) {
		throw new NshHostError("INVALID_ARGS", "Invalid approval optionId");
	}
	if (rec.feedback !== undefined) {
		if (
			typeof rec.feedback !== "string" ||
			rec.feedback.length > 2000 ||
			hasControlChar(rec.feedback, { allowTabNewline: true })
		) {
			throw new NshHostError("INVALID_ARGS", "Invalid approval feedback");
		}
	}
	if (
		rec.extraConsumerIds !== undefined &&
		(!Array.isArray(rec.extraConsumerIds) ||
			rec.extraConsumerIds.length > 32 ||
			!rec.extraConsumerIds.every(
				(item) => typeof item === "string" && item.length > 0 && item.length <= 128 && !hasControlChar(item),
			))
	) {
		throw new NshHostError("INVALID_ARGS", "Invalid extraConsumerIds");
	}
	// Security invariant: NEVER read client-supplied effect or scopeSummary.
	return {
		optionId: rec.optionId.trim(),
		...(typeof rec.feedback === "string" ? { feedback: rec.feedback } : {}),
		...(Array.isArray(rec.extraConsumerIds) ? { extraConsumerIds: rec.extraConsumerIds } : {}),
	};
}

function resolveTrustApproval(
	ctx: NshHostContext,
	requestId: string,
	rawDecision: unknown,
	contextual: ApproveActionOptionPayload | null,
): boolean {
	const sessions = ctx.backend.sessions;
	const trust = sessions?.listPendingTrusts?.().find((t) => t.id === requestId);
	if (!trust || !sessions) return false;
	const decision: PermissionDecision = contextual
		? contextual.optionId === "trust" || contextual.optionId === "allow_always"
			? "always"
			: contextual.optionId === "deny"
				? "deny"
				: (() => {
						throw new NshHostError("INVALID_ARGS", "Project trust needs explicit trust or deny option");
					})()
		: (String(rawDecision ?? "deny") as PermissionDecision);
	const index = trust.options.findIndex((o) => o.key === (decision === "always" ? "trust" : "deny"));
	if (index < 0 || !(decision === "deny" || decision === "always"))
		throw new NshHostError("INVALID_ARGS", "Project trust needs explicit always or deny");
	sessions.respondTrust(requestId, index);
	ctx.emitEvent({ type: "permission_resolved", requestId, decision });
	return true;
}

function createApprovalOps(ctx: NshHostContext): Record<string, RpcHandler> {
	return {
		"ops.approveAction": async (rawRequestId, rawDecision): Promise<void> => {
			const requestId = String(rawRequestId ?? "");
			const contextual = parseContextualOptionPayload(rawDecision);
			if (resolveTrustApproval(ctx, requestId, rawDecision, contextual)) return;
			if (contextual) {
				const approvals = ctx.backend.approvals;
				if (!approvals) throw new NshHostError("NOT_FOUND", "Approval expired");
				const result = approvals.respondContextual(requestId, contextual);
				if (!result.ok) throw new NshHostError(result.code, result.error);
				ctx.telemetry?.notePermissionDecision?.(requestId, result.decision.allowed);
				ctx.telemetry?.clearPermissionDecision?.(requestId);
				if (!approvals.onResolved) {
					ctx.emitEvent({
						type: "permission_resolved",
						requestId,
						decision: result.decision.wireDecision,
					});
				}
				return;
			}
			const decision = String(rawDecision ?? "deny") as PermissionDecision;
			const answer = mapPermissionDecision(decision);
			ctx.telemetry?.notePermissionDecision?.(requestId, decision !== "deny");
			let resolved: string | undefined;
			try {
				resolved = ctx.backend.approvals?.respond(requestId, answer);
			} finally {
				ctx.telemetry?.clearPermissionDecision?.(requestId);
			}
			if (!resolved) throw new NshHostError("NOT_FOUND", "Approval expired");
			if (!ctx.backend.approvals?.onResolved) {
				ctx.emitEvent({ type: "permission_resolved", requestId, decision });
			}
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
