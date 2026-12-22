import { opendir } from "node:fs/promises";
import { basename } from "node:path";
import type { ProjectMeta, ProjectSpaceItem, SessionMeta } from "@drone/shared";
import { foldProjectPath, normalizeProjectPathAsync } from "../../project/project-path";
import type { ProjectGoal, ProjectSpace } from "../types";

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
				return {
					id: row?.id ?? cwd,
					cwd,
					name: row?.name ?? basename(cwd),
					trusted: isTrusted,
					archived: row?.archived,
					goals,
					background: meta.description,
					sessionCount,
				};
			})();
			return withSoftTimeout(probe, timeoutMs, fallback);
		}),
	);
}
