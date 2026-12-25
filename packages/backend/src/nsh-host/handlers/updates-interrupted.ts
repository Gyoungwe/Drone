import { lstatSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type {
	InterruptedOnRestartSnapshot,
	InterruptedRestartSession,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { atomicWriteFileSync } from "../../atomic-write";
import { droneDir } from "../../storage/drone-dir";
import type { NshHostContext } from "../types";

const SNAPSHOT_FILENAME = "interrupted-on-restart.json";
const MAX_SNAPSHOT_BYTES = 512 * 1024;
const SNAPSHOT_TTL_MS = 24 * 60 * 60_000;
const RECENT_UPDATE_RESTART_GUARD_MS = 60_000;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const UNSAFE_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function resolveInterruptedOnRestartPath(agentDir: string): string {
	return join(droneDir(agentDir), "nsh", SNAPSHOT_FILENAME);
}

export function countActiveRunningSessions(ctx: Pick<NshHostContext, "backend">): number {
	const active = ctx.backend?.sessions?.listActiveSessionRuntime?.() ?? [];
	let count = 0;
	for (const rt of active) {
		if (rt.streaming || rt.compacting) count += 1;
	}
	return count;
}

function sanitizeWorkspaceLabel(rawCwd: unknown): string | undefined {
	if (typeof rawCwd !== "string") return undefined;
	const trimmed = rawCwd.trim().replaceAll("\\", "/").replace(/\/+$/, "");
	if (!trimmed) return undefined;
	const label = basename(trimmed).trim();
	if (
		!label ||
		label === "." ||
		label === ".." ||
		label.includes("/") ||
		label.includes("\\") ||
		label.includes(":")
	) {
		return undefined;
	}
	return label.slice(0, 120);
}

function assertNoSymlinkPath(filePath: string): void {
	const parentDir = dirname(filePath);
	const parentStat = lstatSync(parentDir, { throwIfNoEntry: false });
	if (parentStat?.isSymbolicLink()) {
		throw new Error("Refusing to access interrupted-on-restart snapshot inside symlink directory");
	}
	const fileStat = lstatSync(filePath, { throwIfNoEntry: false });
	if (fileStat?.isSymbolicLink()) {
		throw new Error("Refusing to overwrite symlink interrupted-on-restart snapshot");
	}
}

export function hasRecentUpdateRestartSnapshot(agentDir: string, nowMs = Date.now()): boolean {
	const existing = readInterruptedOnRestartSnapshot(agentDir, nowMs);
	if (existing?.reason !== "update-restart") return false;
	const capturedMs = Date.parse(existing.capturedAt);
	return (
		Number.isFinite(capturedMs) &&
		nowMs - capturedMs >= 0 &&
		nowMs - capturedMs <= RECENT_UPDATE_RESTART_GUARD_MS
	);
}

export async function captureInterruptedSessionsSnapshot(
	ctx: Pick<NshHostContext, "agentDir" | "backend">,
	options: {
		readonly reason: "update-restart" | "shutdown";
		readonly targetVersion?: string | null;
	},
): Promise<InterruptedOnRestartSnapshot | null> {
	if (options.reason === "shutdown" && hasRecentUpdateRestartSnapshot(ctx.agentDir)) {
		return readInterruptedOnRestartSnapshot(ctx.agentDir);
	}
	const runtimeList = (ctx.backend?.sessions?.listActiveSessionRuntime?.() ?? []).filter(
		(rt) => (rt.streaming || rt.compacting) && SAFE_SESSION_ID_RE.test(rt.sessionId),
	);
	if (runtimeList.length === 0) {
		clearInterruptedOnRestartSnapshot(ctx.agentDir);
		return null;
	}
	const sessions: InterruptedRestartSession[] = [];
	for (const rt of runtimeList) {
		let title: string | undefined;
		let workspaceLabel: string | undefined;
		try {
			const meta = await ctx.backend.sessions?.findSessionMeta?.(rt.sessionId);
			const metaName =
				typeof meta?.name === "string" && meta.name.trim()
					? meta.name.trim()
					: typeof (meta as { title?: unknown } | undefined)?.title === "string"
						? String((meta as { title?: unknown }).title).trim()
						: "";
			if (metaName) title = metaName.slice(0, 200);
			workspaceLabel = sanitizeWorkspaceLabel(meta?.cwd);
		} catch {
			// Best-effort metadata lookup; never block restart snapshot.
		}
		sessions.push({
			sessionId: rt.sessionId,
			...(title ? { title } : {}),
			...(workspaceLabel ? { workspaceLabel } : {}),
			...(typeof rt.runStartedAt === "number" ? { runStartedAt: rt.runStartedAt } : {}),
			...(typeof rt.activeRunId === "string" ? { activeRunId: rt.activeRunId } : {}),
			streaming: Boolean(rt.streaming),
			compacting: Boolean(rt.compacting),
		});
	}
	const snapshot: InterruptedOnRestartSnapshot = {
		schemaVersion: 1,
		capturedAt: new Date().toISOString(),
		reason: options.reason,
		...(options.targetVersion ? { targetVersion: options.targetVersion } : {}),
		sessions,
	};
	const filePath = resolveInterruptedOnRestartPath(ctx.agentDir);
	assertNoSymlinkPath(filePath);
	atomicWriteFileSync(filePath, `${JSON.stringify(snapshot, null, 2)}\n`, {
		mode: 0o600,
		dirMode: 0o700,
	});
	return snapshot;
}

function normalizeSessionItem(raw: unknown): InterruptedRestartSession | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.sessionId !== "string" || !SAFE_SESSION_ID_RE.test(rec.sessionId.trim())) return null;
	const workspaceLabel = sanitizeWorkspaceLabel(rec.workspaceLabel);
	return {
		sessionId: rec.sessionId.trim(),
		...(typeof rec.title === "string" && rec.title.trim() ? { title: rec.title.trim().slice(0, 200) } : {}),
		...(workspaceLabel ? { workspaceLabel } : {}),
		...(typeof rec.runStartedAt === "number" ? { runStartedAt: rec.runStartedAt } : {}),
		...(typeof rec.activeRunId === "string" ? { activeRunId: rec.activeRunId } : {}),
		streaming: rec.streaming === true,
		compacting: rec.compacting === true,
	};
}

export function readInterruptedOnRestartSnapshot(
	agentDir: string,
	nowMs = Date.now(),
): InterruptedOnRestartSnapshot | null {
	const filePath = resolveInterruptedOnRestartPath(agentDir);
	const st = lstatSync(filePath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_SNAPSHOT_BYTES) return null;
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8"), (key, value) =>
			UNSAFE_JSON_KEYS.has(key) ? undefined : value,
		) as Record<string, unknown>;
		if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.sessions)) return null;
		const capturedAt = typeof parsed.capturedAt === "string" ? parsed.capturedAt : "";
		const capturedMs = Date.parse(capturedAt);
		if (!Number.isFinite(capturedMs) || nowMs - capturedMs > SNAPSHOT_TTL_MS) {
			clearInterruptedOnRestartSnapshot(agentDir);
			return null;
		}
		const sessions = parsed.sessions
			.map(normalizeSessionItem)
			.filter((item): item is InterruptedRestartSession => item !== null);
		if (sessions.length === 0) return null;
		return {
			schemaVersion: 1,
			capturedAt,
			reason: parsed.reason === "shutdown" ? "shutdown" : "update-restart",
			...(typeof parsed.targetVersion === "string" ? { targetVersion: parsed.targetVersion } : {}),
			sessions,
		};
	} catch {
		return null;
	}
}

export function clearInterruptedOnRestartSnapshot(agentDir: string): { readonly cleared: boolean } {
	const filePath = resolveInterruptedOnRestartPath(agentDir);
	const st = lstatSync(filePath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) return { cleared: false };
	rmSync(filePath, { force: true });
	return { cleared: true };
}
