import { opendir } from "node:fs/promises";
import { basename } from "node:path";
import {
	type ProjectMeta,
	type ProjectSpaceItem,
	type SessionMeta,
	validateRemoteDirPath,
} from "@drone/shared";
import { mkdirRemote } from "../../compute/remote-fs";
import { createVaultCredentialProvider, hostNeedsSsh2 } from "../../compute/ssh-credential-provider";
import { foldProjectPath, normalizeProjectPathAsync } from "../../project/project-path";
import type { ProjectSpaceService } from "../../project/project-space";
import { privateState } from "../state";
import {
	type ComputeHostAuthType,
	type NshHostContext,
	NshHostError,
	type ProjectGoal,
	type ProjectRemoteBinding,
	type ProjectSpace,
} from "../types";

export const DEFAULT_PROJECT_PROBE_TIMEOUT_MS = 1500;
const inFlightDirProbes = new Map<string, Promise<boolean>>();
const timedOutDirProbes = new Set<string>();

/**
 * Races an async I/O probe against a soft timeout. If a single project directory hangs
 * (e.g. macOS TCC permission prompt on `~/Downloads` or `~/Documents`), returns `fallback`
 * cleanly without leaking timers or unhandled rejections.
 */
export async function withSoftTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
	promise.catch(() => undefined);
	if (timeoutMs <= 0) return promise;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<T>((resolve) => {
				timer = setTimeout(() => resolve(fallback), timeoutMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/**
 * Probes directory access on the libuv worker thread pool via `opendir` + immediate `close`.
 * On macOS, opening a TCC-protected folder (`~/Downloads`, `~/Documents`, `~/Desktop`) triggers
 * the TCC check off the Node main thread so hung/denied folders never run synchronous `fs.*Sync`
 * inside `projectTrust.read(cwd)`. Missing paths (`ENOENT`/`ENOTDIR`) return `true` immediately.
 */
async function probeProjectDirAccess(cwd: string): Promise<boolean> {
	try {
		const dir = await opendir(cwd);
		await dir.close().catch(() => undefined);
		return true;
	} catch (error) {
		const code = (error as { code?: string } | null)?.code;
		return code === "ENOENT" || code === "ENOTDIR";
	}
}

async function runDirProbe(
	cwd: string,
	timeoutMs: number,
	customProbe?: (cwd: string) => Promise<boolean>,
): Promise<boolean> {
	if (customProbe) {
		return withSoftTimeout(
			Promise.resolve()
				.then(() => customProbe(cwd))
				.catch(() => false),
			timeoutMs,
			false,
		);
	}
	if (timeoutMs > 0 && timedOutDirProbes.has(cwd)) return false;
	let work = inFlightDirProbes.get(cwd);
	if (!work) {
		const started = probeProjectDirAccess(cwd).finally(() => {
			if (inFlightDirProbes.get(cwd) === started) inFlightDirProbes.delete(cwd);
			timedOutDirProbes.delete(cwd);
		});
		started.catch(() => undefined);
		inFlightDirProbes.set(cwd, started);
		work = started;
	}
	if (timeoutMs <= 0) return work;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => {
					if (inFlightDirProbes.get(cwd) === work) timedOutDirProbes.add(cwd);
					resolve(false);
				}, timeoutMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

export interface NonBlockingProjectListInput {
	readonly projects: readonly string[];
	readonly saved: readonly ProjectSpace[];
	readonly metas: readonly SessionMeta[];
	readonly archivedIds: readonly string[];
	readonly isTrusted: (cwd: string) => boolean;
	readonly readMeta: (cwd: string) => Promise<ProjectMeta>;
	readonly spaceItemsToGoals: (items: readonly ProjectSpaceItem[]) => ProjectGoal[];
	readonly timeoutMs?: number;
	readonly probeDir?: (cwd: string) => Promise<boolean>;
}

/**
 * Builds the `ops.listProjects` response using async I/O and per-project soft timeouts
 * so one hung/TCC-protected directory never blocks other projects or unrelated RPCs.
 * Degraded/timed-out entries strictly fail closed (`trusted: false`).
 */
export async function listProjectsNonBlocking(input: NonBlockingProjectListInput): Promise<ProjectSpace[]> {
	const timeoutMs = input.timeoutMs ?? DEFAULT_PROJECT_PROBE_TIMEOUT_MS;
	const archivedSet = new Set(input.archivedIds);
	const sessionCounts = new Map<string, number>();

	const activeMetas = input.metas.filter((m) => !m.archived && !archivedSet.has(m.sessionId) && m.cwd);
	const metaKeys = await Promise.all(activeMetas.map((m) => normalizeProjectPathAsync(m.cwd, { timeoutMs })));
	for (const key of metaKeys) {
		if (!key) continue;
		sessionCounts.set(key, (sessionCounts.get(key) ?? 0) + 1);
	}
	// Match saved project metadata lexically (case/slash/NFC) without following symlinks,
	// so a symlink swap onto an outside directory can never inherit a saved row's identity.
	const savedByKey = new Map<string, ProjectSpace>();
	for (const row of input.saved) {
		const key = foldProjectPath(row.cwd);
		if (key && !savedByKey.has(key)) savedByKey.set(key, row);
	}

	return Promise.all(
		input.projects.map(async (cwd): Promise<ProjectSpace> => {
			const cwdKey = await normalizeProjectPathAsync(cwd, { timeoutMs });
			const lexKey = foldProjectPath(cwd);
			const row = (lexKey ? savedByKey.get(lexKey) : undefined) ?? input.saved.find((p) => p.cwd === cwd);
			const sessionCount = sessionCounts.get(cwdKey) ?? 0;
			const fallback: ProjectSpace = {
				id: row?.id ?? cwd,
				cwd,
				name: row?.name ?? basename(cwd),
				trusted: false,
				archived: row?.archived,
				goals: row?.goals ?? [],
				background: undefined,
				sessionCount,
			};
			const probe = (async (): Promise<ProjectSpace> => {
				const accessible = await runDirProbe(cwd, timeoutMs, input.probeDir);
				if (!accessible) return fallback;
				const isTrusted = input.isTrusted(cwd);
				const meta = await input.readMeta(cwd).catch(() => ({}) as ProjectMeta);
				const goals =
					isTrusted && meta.items !== undefined ? input.spaceItemsToGoals(meta.items) : (row?.goals ?? []);
				const remoteBinding: ProjectRemoteBinding | undefined =
					isTrusted && meta.defaultHost && meta.remoteDir
						? {
								hostId: meta.defaultHost,
								remoteDir: meta.remoteDir,
								...(meta.remoteBindingSource ? { source: meta.remoteBindingSource } : {}),
							}
						: undefined;
				return {
					id: row?.id ?? cwd,
					cwd,
					name: row?.name ?? basename(cwd),
					trusted: isTrusted,
					archived: row?.archived,
					goals,
					background: meta.description,
					sessionCount,
					...(remoteBinding ? { remoteBinding } : {}),
				};
			})();
			return withSoftTimeout(probe, timeoutMs, fallback);
		}),
	);
}

export async function applyProjectRemoteBinding(
	ctx: NshHostContext,
	sources: {
		readonly list: () => Promise<ProjectSpace[]>;
		readonly space: ProjectSpaceService;
		readonly trusted: (cwd: string) => boolean;
	},
	rawProjectId: unknown,
	rawBinding: unknown,
): Promise<ProjectSpace> {
	const projectId = typeof rawProjectId === "string" ? rawProjectId.trim() : "";
	if (!projectId) throw new NshHostError("INVALID_ARGS", "Project id is required");
	const projects = await sources.list();
	const project = projects.find((p) => p.id === projectId);
	if (!project) throw new NshHostError("NOT_FOUND", "Unknown project");
	if (!sources.trusted(project.cwd)) throw new NshHostError("UNTRUSTED", "Project is not trusted");
	if (rawBinding === null) {
		await sources.space.set(project.cwd, { defaultHost: "", remoteDir: "", remoteBindingSource: "" });
		ctx.emitEvent({
			type: "remote_binding_updated",
			projectId: project.id,
			projectDir: project.cwd,
			remoteBinding: null,
		});
		const updated = (await sources.list()).find((p) => p.id === project.id);
		return updated ?? { ...project, remoteBinding: undefined };
	}
	if (!rawBinding || typeof rawBinding !== "object" || Array.isArray(rawBinding))
		throw new NshHostError("INVALID_ARGS", "Remote binding payload must be an object or null");
	const input = rawBinding as { hostId?: unknown; remoteDir?: unknown; createDir?: unknown };
	const hostId = typeof input.hostId === "string" ? input.hostId.trim() : "";
	if (!hostId || hostId.toLowerCase() === "local")
		throw new NshHostError("INVALID_ARGS", "Valid remote hostId is required");
	let remoteDir: string;
	try {
		remoteDir = validateRemoteDirPath(input.remoteDir);
	} catch (error) {
		throw new NshHostError("INVALID_ARGS", error instanceof Error ? error.message : "Invalid remoteDir");
	}
	const registeredHosts = (await ctx.backend.computeAdapter?.listHosts()) ?? [];
	if (!registeredHosts.some((h) => h.id === hostId && h.kind !== "local"))
		throw new NshHostError("NOT_FOUND", "Compute host not found");
	if (input.createDir === true) {
		const profile = await ctx.backend.compute?.getHost(hostId);
		if (
			!profile ||
			profile.host.trim().toLowerCase() === "local" ||
			profile.alias.trim().toLowerCase() === "local"
		)
			throw new NshHostError("NOT_FOUND", "Compute host profile not found");
		const authMap = await privateState<Record<string, ComputeHostAuthType>>(
			ctx,
			"compute-host-auth",
			() => ({}),
		)
			.read()
			.catch(() => ({}) as Record<string, ComputeHostAuthType>);
		const preferSsh2 = await hostNeedsSsh2(hostId, ctx.backend.extensionCredentials, authMap[hostId]);
		await mkdirRemote(profile, remoteDir, {
			agentDir: ctx.agentDir,
			credentials: createVaultCredentialProvider(ctx.backend.extensionCredentials),
			preferSsh2,
		});
	}
	await sources.space.set(project.cwd, {
		defaultHost: hostId,
		remoteDir,
		remoteBindingSource: "manual",
	});
	const remoteBinding: ProjectRemoteBinding = { hostId, remoteDir, source: "manual" };
	ctx.emitEvent({
		type: "remote_binding_updated",
		projectId: project.id,
		projectDir: project.cwd,
		remoteBinding,
	});
	const updated = (await sources.list()).find((p) => p.id === project.id);
	return updated ?? { ...project, remoteBinding };
}
