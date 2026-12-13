import { access, constants, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { HostProfile, JobRecord } from "@drone/compute";
import type {
	ComputeHealthSnapshot,
	ComputeHost,
	ComputeHostInput,
	ComputeId,
	ComputeJob,
	ComputeJobProgress,
	ComputeLogChunk,
	ComputeOnboardingStatus,
	ComputeOnboardingStep,
	ComputeSshConfigHost,
	ComputeTerminal,
	ComputeJobInput as ComputeUiJobInput,
} from "@drone/shared";
import { getAgentDir } from "../session-engine/engine";
import type { StorageRegistry } from "../storage/registry";
import type { ComputeExecutor, ComputeService, ComputeServicePort } from "./compute";
import * as hostProjection from "./compute-host-projection";
import {
	applySshActivityToHost,
	applySshProbeToHost,
	parseSshActivityEvent,
	probeHostViaOpenSsh,
	type SshProbeRunner,
} from "./compute-ssh-probe";

export interface ComputeJobFilter {
	states?: readonly ComputeJob["state"][];
	hostId?: ComputeId;
	limit?: number;
}

/**
 * Adapter-owned approval context for remote operations that use quota or cannot be undone. Read-only
 * probes and log reads, and the user's own terminal on a host they registered, are not asked (T727).
 */
export interface ComputeRemoteOperation {
	kind: "submit_job" | "cancel_job";
	hostId?: ComputeId;
	jobId?: ComputeId;
}

/** Dependencies for the renderer projection over B1's durable compute service. */
export interface ComputeHostAdapterOptions {
	service: ComputeServicePort;
	storage?: StorageRegistry;
	agentDir?: string;
	/** The host/session approval boundary. It must reject when no task approval exists. */
	authorizeRemoteOperation?: (operation: ComputeRemoteOperation) => Promise<void>;
	/** Read-only projection of the local user's OpenSSH host aliases. */
	listSshConfig?: () => Promise<ComputeSshConfigHost[]>;
	/** Optional pure-SSH probe runner (injected by tests to avoid spawning real `ssh`). */
	sshProbeRunner?: SshProbeRunner;
}

export interface ComputeHostAdapter {
	init?(): Promise<void>;
	dispose?(): Promise<void> | void;
	listHosts(): Promise<ComputeHost[]>;
	listSshConfig?(): Promise<ComputeSshConfigHost[]>;
	getHost(id: ComputeId): Promise<ComputeHost | null>;
	saveHost(input: ComputeHostInput): Promise<ComputeHost>;
	removeHost(id: ComputeId): Promise<void>;
	probeHost(id: ComputeId): Promise<ComputeHost>;
	recordSshActivity?(event: unknown): Promise<void>;
	getHealthSnapshot(): Promise<ComputeHealthSnapshot>;
	listJobs(filter?: ComputeJobFilter): Promise<ComputeJob[]>;
	getJob(id: ComputeId): Promise<ComputeJob | null>;
	submitJob(input: ComputeUiJobInput): Promise<ComputeJob>;
	/** Host-only rerun of a persisted specification through the normal approval boundary. */
	resubmitJob?(id: ComputeId): Promise<ComputeJob>;
	getLogs(id: ComputeId, cursor?: string): Promise<ComputeLogChunk>;
	cancelJob(id: ComputeId): Promise<void>;
	openTerminal(input: {
		hostId: ComputeId;
		cwd?: string;
		mode?: "shell" | "command";
	}): Promise<ComputeTerminal>;
	getTerminal(id: ComputeId): Promise<ComputeTerminal | null>;
	writeTerminal(id: ComputeId, text: string): Promise<void>;
	closeTerminal(id: ComputeId): Promise<void>;
	getOnboardingStatus(): Promise<ComputeOnboardingStatus[]>;
	checkOnboardingStep(step: ComputeOnboardingStep): Promise<ComputeOnboardingStatus>;
	/** Throws unless the current task/session approval covers this remote effect. */
	authorizeRemoteOperation(operation: ComputeRemoteOperation): Promise<void>;
	onHealthChanged(handler: (snapshot: ComputeHealthSnapshot) => void): () => void;
	onJobUpdated(handler: (job: ComputeJob) => void): () => void;
	onLogChunk(handler: (chunk: ComputeLogChunk) => void): () => void;
	onTerminalOutput(
		handler: (event: { terminalId: ComputeId; text: string; truncated: boolean }) => void,
	): () => void;
	onTerminalClosed(handler: (event: { terminalId: ComputeId }) => void): () => void;
}

type PersistedHost = ComputeHost;

const MAX_LOG_BYTES = 1_048_576;

function desktopMetaOf(profile: HostProfile): PersistedHost | null {
	const raw = asRecord(profile).desktop;
	return raw ? (hostProjection.normalizePersistedHost(raw) ?? null) : null;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function iso(value: unknown, fallback = new Date().toISOString()): string {
	if (typeof value === "string" && value.length > 0) return value;
	if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
	return fallback;
}

function unavailable(operation: string, cause?: unknown): Error {
	const suffix = cause instanceof Error && cause.message ? `: ${cause.message}` : "";
	return new Error(`Compute service unavailable for ${operation}${suffix}`);
}

function statusOf(job: JobRecord): string {
	const status = asRecord(job).status;
	return typeof status === "string" ? status : "unknown";
}

function toUiState(status: string): ComputeJob["state"] {
	switch (status) {
		case "running":
		case "collecting":
			return "running";
		case "succeeded":
			return "succeeded";
		case "failed":
		case "blocked":
		case "partial":
			return "failed";
		case "cancelled":
			return "cancelled";
		case "unknown":
			return "unknown";
		default:
			return "queued";
	}
}

function workflowLabel(job: JobRecord): string | undefined {
	const workflow = asRecord(asRecord(job).spec).workflow;
	const row = asRecord(workflow);
	if (typeof row.name === "string") return row.name;
	const modules = Array.isArray(row.modules) ? row.modules : [];
	const first = asRecord(modules[0]);
	return typeof first.name === "string" ? first.name : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function traceProgress(job: JobRecord, failureReason?: string): ComputeJobProgress | undefined {
	const row = asRecord(job);
	const source = asRecord(row.progress ?? row.traceProgress ?? row.trace);
	const counts = asRecord(source.counts);
	const rawProcesses = Array.isArray(source.processes) ? source.processes : [];
	const processes = rawProcesses.flatMap((item) => {
		const process = asRecord(item);
		if (typeof process.name !== "string" || process.name.length === 0) return [];
		const processCounts = asRecord(process.counts);
		return [
			{
				name: process.name.slice(0, 256),
				...(typeof process.label === "string" ? { label: process.label.slice(0, 160) } : {}),
				...Object.fromEntries(
					["total", "completed", "running", "queued", "failed", "cached"].flatMap((key) => {
						const value = nonNegativeInt(process[key] ?? processCounts[key]);
						return value === undefined ? [] : [[key, value]];
					}),
				),
			},
		];
	});
	const artifactPaths = (asRecord(row.artifacts).entries as unknown[] | undefined) ?? [];
	const multiqcPath = artifactPaths
		.map((item) => asRecord(item).path)
		.find((path): path is string => typeof path === "string" && /multiqc_report\.html$/i.test(path));
	const value: ComputeJobProgress = {
		processes,
		...(typeof source.stage === "string" ? { stage: source.stage.slice(0, 160) } : {}),
		...(nonNegativeInt(source.completedTasks ?? counts.completed) !== undefined
			? { completedTasks: nonNegativeInt(source.completedTasks ?? counts.completed) }
			: {}),
		...(nonNegativeInt(source.totalTasks ?? counts.total) !== undefined
			? { totalTasks: nonNegativeInt(source.totalTasks ?? counts.total) }
			: {}),
		...(nonNegativeInt(source.runningTasks ?? counts.running) !== undefined
			? { runningTasks: nonNegativeInt(source.runningTasks ?? counts.running) }
			: {}),
		...(nonNegativeInt(source.queuedTasks ?? counts.queued) !== undefined
			? { queuedTasks: nonNegativeInt(source.queuedTasks ?? counts.queued) }
			: {}),
		...(nonNegativeInt(source.failedTasks ?? counts.failed) !== undefined
			? { failedTasks: nonNegativeInt(source.failedTasks ?? counts.failed) }
			: {}),
		...(typeof source.tracePath === "string" ? { tracePath: source.tracePath.slice(0, 1024) } : {}),
		...(typeof source.timelinePath === "string" ? { timelinePath: source.timelinePath.slice(0, 1024) } : {}),
		...(typeof source.reportPath === "string" ? { reportPath: source.reportPath.slice(0, 1024) } : {}),
		...(typeof source.multiqcPath === "string"
			? { multiqcPath: source.multiqcPath.slice(0, 1024) }
			: multiqcPath
				? { multiqcPath }
				: {}),
		...(typeof source.failureReason === "string"
			? { failureReason: source.failureReason.slice(0, 1000) }
			: failureReason
				? { failureReason: failureReason.slice(0, 1000) }
				: {}),
	};
	return Object.keys(value).length > 1 || value.processes.length > 0 ? value : undefined;
}

function operationKey(operation: ComputeRemoteOperation): string {
	return JSON.stringify(operation);
}

function computeJob(job: JobRecord): ComputeJob {
	const row = asRecord(job);
	const spec = asRecord(row.spec);
	const resources = asRecord(spec.resources);
	const startedAt = row.startedAt ?? row.processStartedAt;
	const manifest = asRecord(row.artifacts);
	const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
	const artifacts = entries.flatMap((entry) => {
		const item = asRecord(entry);
		if (typeof item.path !== "string" || item.path.length === 0) return [];
		return [
			{
				name: item.path.split(/[\\/]/).pop() || item.path,
				path: item.path,
				...(typeof item.sha256 === "string" ? { sha256: item.sha256 } : {}),
			},
		];
	});
	const budget = {
		coreHours:
			typeof resources.cpus === "number" && typeof resources.wallTimeSeconds === "number"
				? (resources.cpus * resources.wallTimeSeconds) / 3600
				: 0,
		wallMinutes: typeof resources.wallTimeSeconds === "number" ? resources.wallTimeSeconds / 60 : 0,
		diskBytes: typeof manifest.totalBytes === "number" ? Math.max(0, manifest.totalBytes) : 0,
	};
	const error = row.error;
	const summary =
		typeof error === "string"
			? error
			: typeof asRecord(error).message === "string"
				? String(asRecord(error).message)
				: undefined;
	const progress = traceProgress(job, summary);
	return {
		id: String(row.jobId),
		hostId: String(row.hostAlias),
		state: toUiState(statusOf(job)),
		...(typeof row.taskId === "string" ? { taskId: row.taskId } : {}),
		...(typeof row.sessionId === "string" ? { sessionId: row.sessionId } : {}),
		...(workflowLabel(job) ? { label: workflowLabel(job) } : {}),
		...(startedAt !== undefined ? { startedAt: iso(startedAt) } : {}),
		...(statusOf(job) === "succeeded" || statusOf(job) === "failed" || statusOf(job) === "cancelled"
			? { finishedAt: iso(row.updatedAt) }
			: {}),
		...(typeof row.exitCode === "number" ? { exitCode: row.exitCode } : {}),
		budget,
		...(summary ? { publicSummary: summary } : {}),
		...(progress ? { progress } : {}),
		artifacts,
		updatedAt: iso(row.updatedAt),
	};
}

/**
 * Renderer-facing projection over B1's ComputeServicePort. The B1 service is
 * the source of truth for host profiles, jobs and runner events; this class
 * only persists the fields that belong to the desktop contract and maps the
 * richer runner state into the smaller UI state vocabulary.
 */
class ComputeServiceAdapter implements ComputeHostAdapter {
	private readonly service: ComputeServicePort;
	private readonly computeRoot: string;
	private readonly metadata = new Map<string, PersistedHost>();
	private readonly healthHandlers = new Set<(snapshot: ComputeHealthSnapshot) => void>();
	private readonly jobHandlers = new Set<(job: ComputeJob) => void>();
	private readonly logHandlers = new Set<(chunk: ComputeLogChunk) => void>();
	private readonly terminalSessions = new Map<string, Awaited<ReturnType<ComputeService["openTerminal"]>>>();
	private readonly terminalValues = new Map<string, ComputeTerminal>();
	private readonly terminalOutputHandlers = new Set<
		(handler: { terminalId: ComputeId; text: string; truncated: boolean }) => void
	>();
	private readonly terminalClosedHandlers = new Set<(event: { terminalId: ComputeId }) => void>();
	private readonly approved = new Set<string>();
	private readonly authorize?: (operation: ComputeRemoteOperation) => Promise<void>;
	private readonly sshConfig?: () => Promise<ComputeSshConfigHost[]>;
	private readonly sshProbeRunner?: SshProbeRunner;
	private unsubscribeService?: () => void;
	private initPromise?: Promise<void>;
	private initialized = false;
	private disposed = false;

	constructor(options: ComputeHostAdapterOptions) {
		this.service = options.service;
		this.authorize = options.authorizeRemoteOperation;
		this.sshConfig = options.listSshConfig;
		this.sshProbeRunner = options.sshProbeRunner;
		const agentDir = options.agentDir ?? getAgentDir();
		this.computeRoot = join(agentDir, "drone", "compute");
	}

	async init(): Promise<void> {
		if (this.initialized) return;
		if (this.initPromise) return this.initPromise;
		this.initPromise = (async () => {
			await this.service.init();
			const profiles = await this.service.listHosts();
			for (const profile of profiles) {
				const meta = desktopMetaOf(profile);
				if (meta) this.metadata.set(profile.alias, meta);
			}
			await this.migrateLegacyDesktopHosts(profiles);
			this.unsubscribeService = this.service.onEvent((event) => {
				if (event.type === "logs") return;
				void this.emitJob(event.jobId);
			});
			this.initialized = true;
			await this.syncMetadata(profiles);
		})().catch((error) => {
			this.initPromise = undefined;
			throw error;
		});
		return this.initPromise;
	}

	private async migrateLegacyDesktopHosts(profiles: readonly HostProfile[]): Promise<void> {
		let raw: unknown;
		try {
			raw = JSON.parse(await readFile(join(this.computeRoot, "desktop-hosts.json"), "utf8"));
		} catch {
			return;
		}
		if (!Array.isArray(raw)) return;
		const byAlias = new Map(profiles.map((profile) => [profile.alias, profile]));
		for (const value of raw) {
			const host = hostProjection.normalizePersistedHost(value);
			if (!host || this.metadata.has(host.alias)) continue;
			const profile = byAlias.get(host.alias);
			if (!profile) continue;
			this.metadata.set(host.alias, host);
			await this.service.upsertHost({ ...profile, desktop: structuredClone(host) } as HostProfile);
		}
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		this.unsubscribeService?.();
		this.unsubscribeService = undefined;
		this.healthHandlers.clear();
		this.jobHandlers.clear();
		this.logHandlers.clear();
		for (const session of this.terminalSessions.values()) void session.close();
		this.terminalSessions.clear();
		this.terminalValues.clear();
		this.terminalOutputHandlers.clear();
		this.terminalClosedHandlers.clear();
		this.approved.clear();
	}

	async listHosts(): Promise<ComputeHost[]> {
		await this.init();
		const profiles = await this.service.listHosts();
		await this.syncMetadata(profiles);
		return profiles.map((profile) => this.projectHost(profile));
	}

	async listSshConfig(): Promise<ComputeSshConfigHost[]> {
		if (!this.sshConfig) return [];
		return (await this.sshConfig()).map((entry) => structuredClone(entry));
	}

	async getHost(id: ComputeId): Promise<ComputeHost | null> {
		await this.init();
		const profile = await this.service.getHost(id);
		if (!profile) return null;
		await this.syncMetadata([profile], false);
		return this.projectHost(profile);
	}

	async saveHost(input: ComputeHostInput): Promise<ComputeHost> {
		await this.init();
		if (
			input.endpoint &&
			(input.endpoint.includes("@") ||
				/(?:token|password|secret|private[_-]?key)\s*[=:]/i.test(input.endpoint))
		)
			throw new Error("Host endpoints cannot contain credentials or private keys.");
		const previous = await this.service.getHost(input.alias);
		const profile: HostProfile = {
			alias: input.alias,
			host: input.endpoint ?? previous?.host ?? (input.kind === "local" ? "local" : input.alias),
			...((input.port ?? previous?.port) ? { port: input.port ?? previous?.port } : {}),
			...((input.user ?? previous?.username) ? { username: input.user ?? previous?.username } : {}),
			...(input.identityFile
				? { identityFile: input.identityFile }
				: previous?.identityFile
					? { identityFile: previous.identityFile }
					: {}),
			...(input.jumpHosts
				? { jumpHosts: input.jumpHosts }
				: previous?.jumpHosts
					? { jumpHosts: previous.jumpHosts }
					: {}),
			...(input.hostKeyFingerprint
				? { hostKeyFingerprint: input.hostKeyFingerprint }
				: previous?.hostKeyFingerprint
					? { hostKeyFingerprint: previous.hostKeyFingerprint }
					: {}),
			...(input.kind === "ssh"
				? { transport: "builtin-ssh" as const }
				: input.kind === "scheduler"
					? { transport: "openssh" as const }
					: previous?.transport
						? { transport: previous.transport }
						: {}),
		};
		const old = this.metadata.get(input.alias) ?? (previous ? desktopMetaOf(previous) : null);
		const timestamp = new Date().toISOString();
		const host: ComputeHost = {
			...(old ?? hostProjection.defaultComputeHost(profile)),
			id: input.alias,
			alias: input.alias,
			displayName: input.displayName,
			kind: input.kind,
			...(input.endpoint ? { endpoint: input.endpoint } : {}),
			...(input.port ? { port: input.port } : {}),
			...(input.user ? { user: input.user } : {}),
			...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
			managed: input.managed ?? old?.managed ?? true,
			createdAt: old?.createdAt ?? timestamp,
			updatedAt: timestamp,
		};
		await this.service.upsertHost({ ...profile, desktop: structuredClone(host) } as HostProfile);
		this.metadata.set(host.alias, host);
		this.emitHealth();
		return structuredClone(host);
	}

	async removeHost(id: ComputeId): Promise<void> {
		await this.init();
		const removed = await this.service.removeHost(id);
		if (!removed) throw new Error(`Compute host not found: ${id}`);
		this.metadata.delete(id);
		this.emitHealth();
	}

	async probeHost(id: ComputeId): Promise<ComputeHost> {
		await this.init();
		const profile = await this.service.getHost(id);
		if (!profile) throw new Error(`Compute host not found: ${id}`);
		const existing = this.projectHost(profile);
		const isRemoteSsh = existing.kind === "ssh" || existing.kind === "scheduler";
		const runnerAvailable = this.hasRunnerMethod("probeHost");
		if (!isRemoteSsh) await this.requireRunner("host probe", "probeHost");
		if (runnerAvailable) {
			try {
				const capability = await this.service.probeHost(id);
				return await this.saveProbedHost(hostProjection.projectRunnerProbeHost(existing, capability));
			} catch (error) {
				if (!isRemoteSsh) {
					await this.recordProbeFailure(id, error);
					throw unavailable("host probe", error);
				}
			}
		}
		try {
			const summary = await probeHostViaOpenSsh(profile, this.computeRoot, this.sshProbeRunner);
			return await this.saveProbedHost(applySshProbeToHost(existing, summary));
		} catch (error) {
			await this.recordProbeFailure(id, error);
			throw unavailable("host probe", error);
		}
	}

	async recordSshActivity(raw: unknown): Promise<void> {
		const event = parseSshActivityEvent(raw);
		if (!event) return;
		await this.init();
		const profiles = await this.service.listHosts();
		const matched = profiles.find(
			(p) =>
				p.alias === event.host ||
				p.alias === event.alias ||
				p.host === event.host ||
				(event.endpoint && p.host === event.endpoint),
		);
		if (matched && (matched.alias === "local" || matched.host === "local")) return;
		const profile =
			matched ??
			(await this.service.upsertHost({
				alias: event.alias,
				host: event.endpoint ?? event.host,
				...(event.port ? { port: event.port } : {}),
				...(event.user ? { username: event.user } : {}),
				transport: "openssh",
			}));
		await this.saveProbedHost(applySshActivityToHost(this.projectHost(profile), event));
	}

	async getHealthSnapshot(): Promise<ComputeHealthSnapshot> {
		const hosts = await this.listHosts();
		return {
			checkedAt: new Date().toISOString(),
			hosts: hosts.map((host) => ({ id: host.id, alias: host.alias, ...host.health })),
		};
	}

	async listJobs(filter?: ComputeJobFilter): Promise<ComputeJob[]> {
		await this.init();
		const states = filter?.states ? new Set(filter.states) : undefined;
		const jobs = (await this.service.listJobs())
			.map(computeJob)
			.filter((job) => !states || states.has(job.state))
			.filter((job) => !filter?.hostId || job.hostId === filter.hostId);
		return jobs.slice(0, Math.min(filter?.limit ?? 100, 100));
	}

	async getJob(id: ComputeId): Promise<ComputeJob | null> {
		await this.init();
		const job = await this.service.getJob(id);
		return job ? computeJob(job) : null;
	}

	async submitJob(input: ComputeUiJobInput): Promise<ComputeJob> {
		await this.init();
		await this.requireRunner("job submission", "submit");
		await this.requireAuthorization({ kind: "submit_job", hostId: input.hostId });
		const job = await this.service.submit({
			...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
			hostAlias: input.hostId,
			workflow: {
				name: input.workflow.name,
				version: input.workflow.version,
				...(input.workflow.source ? { source: input.workflow.source } : {}),
				...(input.workflow.specHash ? { specHash: input.workflow.specHash } : {}),
			},
			...(input.remoteWorkDir ? { remoteWorkDir: input.remoteWorkDir } : {}),
			...(input.resources ? { resources: input.resources } : {}),
			...(input.readPaths ? { remoteRead: input.readPaths } : {}),
			...(input.writePaths ? { remoteWrite: input.writePaths } : {}),
			...(input.outputs ? { outputs: input.outputs } : {}),
		});
		const projected = computeJob(job);
		this.emitJobValue(projected);
		return projected;
	}

	async resubmitJob(id: ComputeId): Promise<ComputeJob> {
		await this.init();
		await this.requireRunner("job submission", "submit");
		const original = await this.service.getJob(id);
		if (!original) throw new Error("Original compute job is unavailable");
		await this.requireAuthorization({ kind: "submit_job", hostId: original.hostAlias });
		// Allocate a fresh execution identity while retaining the exact graph,
		// input references, resource limits and B7 preflight fields.
		const { jobId: _jobId, idempotencyKey: _idempotencyKey, ...spec } = original.spec;
		const job = await this.service.submit(spec);
		const projected = computeJob(job);
		this.emitJobValue(projected);
		return projected;
	}

	async getLogs(id: ComputeId, cursor = ""): Promise<ComputeLogChunk> {
		await this.init();
		await this.requireRunner("job logs", "logs");
		try {
			const result = await this.service.logs(id, cursor);
			const pieces = result.events.map((event) => (typeof event.text === "string" ? event.text : ""));
			const fullText = pieces.join("");
			const truncated = Boolean(
				fullText.length > MAX_LOG_BYTES || pieces.some((piece) => piece.length > MAX_LOG_BYTES),
			);
			const chunk: ComputeLogChunk = {
				jobId: id,
				cursor: result.cursor ?? cursor,
				text: fullText.slice(0, MAX_LOG_BYTES),
				truncated,
				at: new Date().toISOString(),
			};
			for (const handler of this.logHandlers) handler(structuredClone(chunk));
			return chunk;
		} catch (error) {
			throw unavailable("job logs", error);
		}
	}

	async cancelJob(id: ComputeId): Promise<void> {
		await this.init();
		await this.requireRunner("job cancellation", "cancel");
		await this.requireAuthorization({ kind: "cancel_job", jobId: id });
		try {
			const job = await this.service.cancel(id);
			this.emitJobValue(computeJob(job));
		} catch (error) {
			throw unavailable("job cancellation", error);
		}
	}

	async openTerminal(input: {
		hostId: ComputeId;
		cwd?: string;
		mode?: "shell" | "command";
	}): Promise<ComputeTerminal> {
		await this.init();
		await this.requireRunner("terminal transport", "openTerminal");
		const session = await this.service.openTerminal(input.hostId, input);
		const now = new Date().toISOString();
		const terminal: ComputeTerminal = {
			id: session.id,
			hostId: input.hostId,
			cwd: session.cwd,
			mode: session.mode,
			state: "open",
			output: "",
			truncated: false,
			startedAt: now,
		};
		this.terminalSessions.set(session.id, session);
		this.terminalValues.set(session.id, terminal);
		session.onOutput((text) => {
			const current = this.terminalValues.get(session.id);
			if (!current) return;
			const output = `${current.output}${text}`;
			const truncated = output.length > 131_072;
			const next = { ...current, output: output.slice(-131_072), truncated };
			this.terminalValues.set(session.id, next);
			for (const handler of this.terminalOutputHandlers)
				handler({ terminalId: session.id, text: text.slice(0, 16_384), truncated });
		});
		return structuredClone(terminal);
	}

	async getTerminal(id: ComputeId): Promise<ComputeTerminal | null> {
		await this.init();
		const terminal = this.terminalValues.get(id);
		return terminal ? structuredClone(terminal) : null;
	}

	async writeTerminal(id: ComputeId, text: string): Promise<void> {
		await this.init();
		const session = this.terminalSessions.get(id);
		if (!session) throw unavailable("terminal transport");
		await session.write(text);
	}

	async closeTerminal(id: ComputeId): Promise<void> {
		await this.init();
		const session = this.terminalSessions.get(id);
		if (!session) return;
		await session.close();
		const current = this.terminalValues.get(id);
		if (current)
			this.terminalValues.set(id, { ...current, state: "closed", endedAt: new Date().toISOString() });
		this.terminalSessions.delete(id);
		for (const handler of this.terminalClosedHandlers) handler({ terminalId: id });
	}

	async getOnboardingStatus(): Promise<ComputeOnboardingStatus[]> {
		const hosts = await this.listHosts();
		const pathReady = async (path: string | undefined): Promise<boolean> => {
			if (!path) return false;
			try {
				await access(path, constants.R_OK);
				return true;
			} catch {
				return false;
			}
		};
		const modelReady = await pathReady(process.env.PI_CODING_AGENT_DIR);
		const projectReady = await pathReady(process.cwd());
		const knowledgeReady = await pathReady(process.env.DRONE_KNOWLEDGE_DIR);
		const remote =
			hosts.length === 0
				? { state: "not_configured" as const, summary: "No compute host has been configured." }
				: hosts.some((host) => host.authState === "ready" && host.health.status === "healthy")
					? { state: "ready" as const, summary: "A compute host is connected and healthy." }
					: { state: "needs_action" as const, summary: "Configure and authenticate a compute host." };
		return [
			{
				step: "model",
				state: modelReady ? "ready" : "needs_action",
				summary: modelReady
					? "Model configuration is available."
					: "Configure a model before running an example task.",
			},
			{
				step: "project",
				state: projectReady ? "ready" : "needs_action",
				summary: projectReady ? "The current project is readable." : "Choose a readable project directory.",
			},
			{
				step: "knowledge",
				state: knowledgeReady ? "ready" : "needs_action",
				summary: knowledgeReady
					? "The knowledge directory is available."
					: "Configure the knowledge directory.",
			},
			{
				step: "literature",
				state: "not_configured",
				summary: "Literature tasks are provided by installed research plugins.",
			},
			{ step: "mcp", state: "ready", summary: "MCP configuration is managed by the host." },
			{ step: "remote-host", ...remote },
			{
				step: "example-task",
				state: remote.state === "ready" ? "ready" : "needs_action",
				summary:
					remote.state === "ready"
						? "A compute example task can be submitted."
						: "Connect and probe a compute host first.",
			},
		];
	}

	async checkOnboardingStep(step: ComputeOnboardingStep): Promise<ComputeOnboardingStatus> {
		return (
			(await this.getOnboardingStatus()).find((item) => item.step === step) ?? {
				step,
				state: "not_configured",
				summary: "This onboarding step is not configured.",
			}
		);
	}

	async authorizeRemoteOperation(operation: ComputeRemoteOperation): Promise<void> {
		if (!this.authorize) throw new Error("Compute remote operation is not authorized");
		await this.authorize(operation);
		this.approved.add(operationKey(operation));
	}

	onHealthChanged(handler: (snapshot: ComputeHealthSnapshot) => void): () => void {
		this.healthHandlers.add(handler);
		return () => this.healthHandlers.delete(handler);
	}

	onJobUpdated(handler: (job: ComputeJob) => void): () => void {
		this.jobHandlers.add(handler);
		return () => this.jobHandlers.delete(handler);
	}

	onLogChunk(handler: (chunk: ComputeLogChunk) => void): () => void {
		this.logHandlers.add(handler);
		return () => this.logHandlers.delete(handler);
	}

	onTerminalOutput(
		handler: (event: { terminalId: ComputeId; text: string; truncated: boolean }) => void,
	): () => void {
		this.terminalOutputHandlers.add(handler);
		return () => this.terminalOutputHandlers.delete(handler);
	}

	onTerminalClosed(handler: (event: { terminalId: ComputeId }) => void): () => void {
		this.terminalClosedHandlers.add(handler);
		return () => this.terminalClosedHandlers.delete(handler);
	}

	private async requireAuthorization(operation: ComputeRemoteOperation): Promise<void> {
		const key = operationKey(operation);
		if (this.approved.delete(key)) return;
		await this.authorizeRemoteOperation(operation);
	}

	private hasRunnerMethod(method: keyof ComputeExecutor): boolean {
		const service = this.service as ComputeService & {
			hasExecutor?: () => boolean;
			hasExecutorMethod?: (name: keyof ComputeExecutor) => boolean;
		};
		if (service.hasExecutor && !service.hasExecutor()) return false;
		if (service.hasExecutorMethod && !service.hasExecutorMethod(method)) return false;
		return true;
	}

	private async requireRunner(operation: string, method: keyof ComputeExecutor): Promise<void> {
		if (!this.hasRunnerMethod(method)) throw unavailable(operation);
	}

	private async saveProbedHost(updated: ComputeHost): Promise<ComputeHost> {
		this.metadata.set(updated.alias, updated);
		await this.persistHostMetadata(updated);
		this.emitHealth();
		return structuredClone(updated);
	}

	private projectHost(profile: HostProfile): ComputeHost {
		const existing = this.metadata.get(profile.alias) ?? desktopMetaOf(profile);
		if (existing) return structuredClone(existing);
		return hostProjection.defaultComputeHost(profile);
	}

	private async syncMetadata(profiles?: readonly HostProfile[], prune = true): Promise<void> {
		const values = profiles ?? (await this.service.listHosts());
		for (const profile of values) {
			if (this.metadata.has(profile.alias)) continue;
			const meta = desktopMetaOf(profile) ?? hostProjection.defaultComputeHost(profile);
			this.metadata.set(profile.alias, meta);
		}
		const aliases = prune ? new Set(values.map((profile) => profile.alias)) : undefined;
		for (const alias of aliases ? this.metadata.keys() : []) {
			if (aliases?.has(alias)) continue;
			this.metadata.delete(alias);
		}
	}

	private async persistHostMetadata(host: ComputeHost): Promise<void> {
		const profile = await this.service.getHost(host.alias);
		if (!profile) return;
		await this.service.upsertHost({ ...profile, desktop: structuredClone(host) } as HostProfile);
	}

	private async recordProbeFailure(id: ComputeId, error: unknown): Promise<void> {
		const profile = await this.service.getHost(id);
		if (!profile) return;
		const host = this.projectHost(profile);
		const details = error instanceof Error ? error.message : String(error);
		const updated: ComputeHost = {
			...host,
			health: {
				...host.health,
				status: "offline",
				checkedAt: new Date().toISOString(),
				details,
				errorCode: "probe_failed",
			},
			updatedAt: new Date().toISOString(),
		};
		this.metadata.set(id, updated);
		await this.persistHostMetadata(updated);
		this.emitHealth();
	}

	private emitHealth(): void {
		void this.getHealthSnapshot()
			.then((snapshot) => [...this.healthHandlers].map((handler) => handler(snapshot)))
			.catch(() => undefined);
	}

	private async emitJob(id: string): Promise<void> {
		const job = await this.service.getJob(id);
		if (job) this.emitJobValue(computeJob(job));
	}

	private emitJobValue(job: ComputeJob): void {
		for (const handler of this.jobHandlers) handler(structuredClone(job));
	}
}

export function createComputeServiceAdapter(options: ComputeHostAdapterOptions): ComputeHostAdapter {
	return new ComputeServiceAdapter(options);
}
