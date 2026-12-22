import type { PermissionAnswer } from "@drone/shared";
import { DirectJobs, redactDirectOutput } from "../../compute/direct-job";
import { runRemote } from "../../compute/direct-remote";
import { normalizeLocalProjectDir } from "../../project/project-path";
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
import { createJobDeleteOps } from "./ops-job-delete";
import {
	assertJobBelongsToProject,
	listScopedJobs,
	optionalSessionId,
	resolveSessionProjectDir,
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
const CONTROL_CHAR_RE = /\p{Cc}/u;
const isReservedLocal = (value: string) => value.trim().toLowerCase() === "local";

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
			const payload = input as Record<string, unknown>;
			const sessionId = optionalSessionId(payload.sessionId);
			const fromSession = await resolveSessionProjectDir(ctx, sessionId);
			const explicitProject = normalizeLocalProjectDir(payload.projectDir);
			const projectDir = fromSession ?? explicitProject;
			return jobs.prepare(
				await profile(id),
				{
					...payload,
					...(sessionId ? { sessionId } : {}),
					...(projectDir ? { projectDir } : {}),
				},
				DIRECT_UI_SCOPE,
			);
		},
		"ops.reviewDirect": async (id, approve, rawOptions) => {
			if (approve !== true) return jobs.discard(String(id), DIRECT_UI_SCOPE);
			const opts =
				rawOptions && typeof rawOptions === "object" && !Array.isArray(rawOptions)
					? (rawOptions as { sessionId?: unknown; projectDir?: unknown })
					: {};
			const sessionId = optionalSessionId(opts.sessionId);
			const fromSession = await resolveSessionProjectDir(ctx, sessionId);
			const explicitProject = normalizeLocalProjectDir(opts.projectDir);
			return jobs.approve(String(id), DIRECT_UI_SCOPE, sessionId, fromSession ?? explicitProject);
		},
		"ops.getJobResult": async (id) => (await jobs.action(String(id), "result")).text,
		"ops.testHost": async (rawId, accepted) => {
			const id = String(rawId ?? "");
			const start = Date.now();
			if (!isReservedLocal(id) && ctx.backend.compute) {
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

const HOST_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const HOST_ADDRESS_RE = /^[a-zA-Z0-9._-]{1,64}$/;

function validateHostId(raw: unknown): string {
	if (typeof raw !== "string" || CONTROL_CHAR_RE.test(raw) || /\s/u.test(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid host id");
	if (!raw || raw === "." || raw === ".." || raw.startsWith("-") || !HOST_ID_RE.test(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid host id");
	return raw;
}

function validateHostLabel(raw: unknown): string {
	if (typeof raw !== "string" || CONTROL_CHAR_RE.test(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid host label");
	const label = raw.trim();
	if (!label || label.length > 120) throw new NshHostError("INVALID_ARGS", "Invalid host label");
	return label;
}

function validateHostAddress(raw: unknown): string {
	if (typeof raw !== "string" || CONTROL_CHAR_RE.test(raw) || /\s/u.test(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid host address");
	if (!raw || raw === "." || raw === ".." || raw.startsWith("-") || !HOST_ADDRESS_RE.test(raw))
		throw new NshHostError("INVALID_ARGS", "Invalid host address");
	return raw;
}

function validateHostScheduler(raw: unknown, fallback: "slurm" | "ssh"): "slurm" | "ssh" {
	if (raw === undefined) return fallback;
	if (raw === "slurm" || raw === "ssh") return raw;
	throw new NshHostError("INVALID_ARGS", "Invalid host scheduler");
}

function validateJobPageArgs(rawId: unknown, cursor: unknown): { id: string; offset?: string } {
	if (typeof rawId !== "string" || !rawId || rawId.length > 256 || CONTROL_CHAR_RE.test(rawId))
		throw new NshHostError("INVALID_ARGS", "Invalid job id");
	if (
		cursor !== undefined &&
		cursor !== null &&
		(typeof cursor !== "string" || cursor.length > 256 || CONTROL_CHAR_RE.test(cursor))
	)
		throw new NshHostError("INVALID_ARGS", "Invalid cursor");
	return { id: rawId, offset: typeof cursor === "string" ? cursor : undefined };
}

function mapComputeHost(h: {
	id: string;
	displayName: string;
	alias: string;
	kind: string;
	health: { status: string };
}): ComputeHost {
	return {
		id: h.id,
		label: h.displayName || h.alias,
		address: h.alias,
		scheduler: h.kind === "scheduler" ? "slurm" : "ssh",
		online: h.health.status === "healthy" || h.health.status === "online",
		cpuUsage: 0,
		memUsage: 0,
	};
}

function createAsyncLock() {
	const state = { tail: Promise.resolve() };
	return async <T>(fn: () => Promise<T>): Promise<T> => {
		const prev = state.tail;
		let release = (): void => undefined;
		state.tail = new Promise<void>((resolve) => {
			release = resolve;
		});
		await prev;
		try {
			return await fn();
		} finally {
			release();
		}
	};
}

function hostGuards(
	adapter: () => NonNullable<NshHostContext["backend"]["computeAdapter"]>,
	jobs: DirectJobs,
) {
	const findHost = async (id: string) =>
		(await adapter().getHost?.(id)) ?? (await adapter().listHosts()).find((h) => h.id === id);
	const findConflict = async (address: string, excludeId?: string) => {
		const lower = address.toLowerCase();
		return (await adapter().listHosts()).find(
			(h) => h.id !== excludeId && (h.id.toLowerCase() === lower || h.alias.toLowerCase() === lower),
		);
	};
	const isLocalHost = (h: { id: string; alias: string; kind: string }) =>
		h.kind === "local" || isReservedLocal(h.id) || isReservedLocal(h.alias);
	const isBusyState = (state: string) => state === "running" || state === "queued";
	const hasActiveJobs = async (host: { id: string; alias: string }) => {
		const targets = new Set([host.id, host.alias]);
		if ((await jobs.list()).some((j) => targets.has(j.hostId) && isBusyState(j.state))) return true;
		for (const target of targets) {
			const sched = await adapter().listJobs({ hostId: target });
			if (sched.some((j) => targets.has(j.hostId) && isBusyState(j.state))) return true;
		}
		return false;
	};
	return { findHost, findConflict, isLocalHost, hasActiveJobs };
}

function parseHostCreate(rawInput: unknown) {
	if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput))
		throw new NshHostError("INVALID_ARGS", "Host payload is required");
	const input = rawInput as { label?: unknown; address?: unknown; scheduler?: unknown };
	const address = validateHostAddress(input.address);
	if (isReservedLocal(address)) throw new NshHostError("INVALID_ARGS", "Cannot add reserved local host");
	return {
		address,
		displayName: validateHostLabel(input.label),
		scheduler: validateHostScheduler(input.scheduler, "ssh"),
	};
}

function parseHostUpdate(rawId: unknown, rawPatch: unknown) {
	const id = validateHostId(rawId);
	if (isReservedLocal(id)) throw new NshHostError("INVALID_ARGS", "Cannot modify local host");
	if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch))
		throw new NshHostError("INVALID_ARGS", "Host update payload is required");
	const patch = rawPatch as { label?: unknown; address?: unknown; scheduler?: unknown };
	const label = patch.label !== undefined ? validateHostLabel(patch.label) : undefined;
	const address = patch.address !== undefined ? validateHostAddress(patch.address) : undefined;
	if (address !== undefined && isReservedLocal(address))
		throw new NshHostError("INVALID_ARGS", "Cannot use reserved local address");
	return { id, label, address, scheduler: patch.scheduler };
}

function hostCrudOps(
	adapter: () => NonNullable<NshHostContext["backend"]["computeAdapter"]>,
	jobs: DirectJobs,
): Record<string, RpcHandler> {
	const withHostLock = createAsyncLock();
	const { findHost, findConflict, isLocalHost, hasActiveJobs } = hostGuards(adapter, jobs);
	return {
		"ops.listHosts": async (): Promise<ComputeHost[]> => (await adapter().listHosts()).map(mapComputeHost),
		"ops.addHost": async (rawInput): Promise<ComputeHost> => {
			const { address, displayName, scheduler } = parseHostCreate(rawInput);
			return withHostLock(async () => {
				if (await findConflict(address)) throw new NshHostError("CONFLICT", "Host address already exists");
				const kind = scheduler === "slurm" ? "scheduler" : "ssh";
				return mapComputeHost(await adapter().saveHost({ alias: address, displayName, kind }));
			});
		},
		"ops.updateHost": async (rawId, rawPatch): Promise<ComputeHost> => {
			const parsed = parseHostUpdate(rawId, rawPatch);
			return withHostLock(async () => {
				const existing = await findHost(parsed.id);
				if (!existing) throw new NshHostError("NOT_FOUND", "Compute host not found");
				if (isLocalHost(existing)) throw new NshHostError("INVALID_ARGS", "Cannot modify local host");
				const displayName = parsed.label ?? (existing.displayName || existing.alias);
				const address = parsed.address ?? existing.alias;
				const scheduler = validateHostScheduler(
					parsed.scheduler,
					existing.kind === "scheduler" ? "slurm" : "ssh",
				);
				if (address !== existing.alias) {
					if (await findConflict(address, existing.id))
						throw new NshHostError("CONFLICT", "Host address already exists");
					if (await hasActiveJobs(existing))
						throw new NshHostError("CONFLICT", "Cannot change address of host with active jobs");
				}
				const kind = scheduler === "slurm" ? "scheduler" : "ssh";
				const saved = await adapter().saveHost({ alias: address, displayName, kind });
				if (address !== existing.alias) await adapter().removeHost(existing.id);
				return mapComputeHost(saved);
			});
		},
		"ops.deleteHost": async (rawId): Promise<{ deleted: true }> => {
			const id = validateHostId(rawId);
			if (isReservedLocal(id)) throw new NshHostError("INVALID_ARGS", "Cannot delete local host");
			return withHostLock(async () => {
				const existing = await findHost(id);
				if (!existing) throw new NshHostError("NOT_FOUND", "Compute host not found");
				if (isLocalHost(existing)) throw new NshHostError("INVALID_ARGS", "Cannot delete local host");
				if (await hasActiveJobs(existing))
					throw new NshHostError("CONFLICT", "Cannot delete host with active jobs");
				await adapter().removeHost(existing.id);
				return { deleted: true };
			});
		},
	};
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
		...hostCrudOps(adapter, jobs),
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
		"ops.getJobLog": async (rawId, rawOptions): Promise<string> => {
			const id = String(rawId ?? "");
			await assertJobBelongsToProject(ctx, adapter, jobs, id, rawOptions);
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
			ctx.telemetry?.notePermissionDecision?.(requestId, decision !== "deny");
			let resolved: string | undefined;
			try {
				resolved = ctx.backend.approvals?.respond(requestId, answer);
			} finally {
				ctx.telemetry?.clearPermissionDecision?.(requestId);
			}
			if (!resolved) throw new NshHostError("NOT_FOUND", "Approval expired");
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
