import { basename } from "node:path";
import type { ProjectMeta, ProjectSpaceItem, SessionMeta } from "@drone/shared";
import { canonicalAsync } from "../../project/project-roster";
import type { ProjectGoal, ProjectSpace } from "../types";

export const DEFAULT_PROJECT_PROBE_TIMEOUT_MS = 1500;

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

export interface NonBlockingProjectListInput {
	readonly projects: readonly string[];
	readonly saved: readonly ProjectSpace[];
	readonly metas: readonly SessionMeta[];
	readonly archivedIds: readonly string[];
	readonly isTrusted: (cwd: string) => boolean;
	readonly readMeta: (cwd: string) => Promise<ProjectMeta>;
	readonly spaceItemsToGoals: (items: readonly ProjectSpaceItem[]) => ProjectGoal[];
	readonly timeoutMs?: number;
}

/**
 * Builds the `ops.listProjects` response using async I/O and per-project soft timeouts
 * so one hung/TCC-protected directory never blocks other projects or unrelated RPCs.
 */
export async function listProjectsNonBlocking(input: NonBlockingProjectListInput): Promise<ProjectSpace[]> {
	const timeoutMs = input.timeoutMs ?? DEFAULT_PROJECT_PROBE_TIMEOUT_MS;
	const archivedSet = new Set(input.archivedIds);
	const sessionCounts = new Map<string, number>();

	const activeMetas = input.metas.filter((m) => !m.archived && !archivedSet.has(m.sessionId) && m.cwd);
	const metaKeys = await Promise.all(activeMetas.map((m) => canonicalAsync(m.cwd, timeoutMs)));
	for (const key of metaKeys) {
		if (!key) continue;
		sessionCounts.set(key, (sessionCounts.get(key) ?? 0) + 1);
	}

	return Promise.all(
		input.projects.map(async (cwd): Promise<ProjectSpace> => {
			const row = input.saved.find((p) => p.cwd === cwd);
			const cwdKey = await canonicalAsync(cwd, timeoutMs);
			const sessionCount = sessionCounts.get(cwdKey) ?? 0;
			const fallback: ProjectSpace = {
				id: row?.id ?? cwd,
				cwd,
				name: row?.name ?? basename(cwd),
				trusted: row?.trusted ?? false,
				archived: row?.archived,
				goals: row?.goals ?? [],
				background: undefined,
				sessionCount,
			};
			const probe = (async (): Promise<ProjectSpace> => {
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
