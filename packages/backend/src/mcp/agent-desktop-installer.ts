import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
	accessSync,
	chmodSync,
	constants,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ComputerUseInstallState } from "@gyoungwe/drone-contracts/nsh-protocol";
import { atomicWriteFileSync } from "../atomic-write";
import { fetchAllowlistedBytes, type UpdateFetch } from "../nsh-host/nsh-updater";
import { NshHostError } from "../nsh-host/types";
import { droneDir } from "../storage/drone-dir";
import { AGENT_DESKTOP_VERSION, getAgentDesktopTarget } from "./agent-desktop-manifest";
import { extractAgentDesktopBinaryFromTarGz } from "./agent-desktop-tar";

export const AGENT_DESKTOP_META_FILENAME = "agent-desktop.meta.json";
export const MAX_AGENT_DESKTOP_ARCHIVE_BYTES = 16 * 1024 * 1024;
const DOWNLOAD_STALL_TIMEOUT_MS = 45_000;
const DOWNLOAD_TOTAL_TIMEOUT_MS = 60_000;
const PROGRESS_THROTTLE_MS = 100;

export interface AgentDesktopMeta {
	readonly schemaVersion: 1;
	readonly version: string;
	readonly archiveSha256: string;
	readonly binarySha256: string;
	readonly platform: NodeJS.Platform;
	readonly arch: string;
	readonly installedAt: string;
}

export interface AgentDesktopInstallProgress {
	readonly state: ComputerUseInstallState;
	readonly progressPct?: number;
}

export interface InstallAgentDesktopOptions {
	readonly agentDir: string;
	readonly platform?: NodeJS.Platform;
	readonly arch?: string;
	readonly signal?: AbortSignal;
	readonly onProgress?: (progress: AgentDesktopInstallProgress) => void;
	readonly fetchImpl?: UpdateFetch;
	readonly allowLoopbackBaseUrl?: string;
	readonly downloadUrlOverride?: string;
	readonly expectedSha256Override?: string;
	readonly now?: () => number;
}

export interface InstallAgentDesktopResult {
	readonly binaryPath: string;
	readonly metaPath: string;
	readonly meta: AgentDesktopMeta;
}

export function managedAgentDesktopDir(agentDir: string): string {
	return join(droneDir(agentDir), "bin");
}

export function managedAgentDesktopBinaryPath(
	agentDir: string,
	platform: NodeJS.Platform = process.platform,
): string {
	const name = platform === "win32" ? "agent-desktop.exe" : "agent-desktop";
	return join(managedAgentDesktopDir(agentDir), name);
}

export function managedAgentDesktopMetaPath(agentDir: string): string {
	return join(managedAgentDesktopDir(agentDir), AGENT_DESKTOP_META_FILENAME);
}

export function sha256Hex(data: Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

export function verifySha256Equal(actualHex: string, expectedHex: string): boolean {
	const a = Buffer.from(actualHex.trim().toLowerCase(), "utf8");
	const b = Buffer.from(expectedHex.trim().toLowerCase(), "utf8");
	return a.length === 64 && b.length === 64 && timingSafeEqual(a, b);
}

function assertNotSymlinkIfExists(path: string): void {
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (info?.isSymbolicLink()) {
		throw new NshHostError("COMPUTER_USE_UNSAFE_PATH", `Refusing symlink path: ${path}`);
	}
}

function safeUnlink(path: string): void {
	try {
		unlinkSync(path);
	} catch {
		// Best-effort cleanup of temp artifact.
	}
}

function writeVerifiedManagedBinary(params: {
	readonly agentDir: string;
	readonly platform: NodeJS.Platform;
	readonly arch: string;
	readonly binaryName: string;
	readonly binaryBytes: Buffer;
	readonly archiveSha256: string;
	readonly signal?: AbortSignal;
}): InstallAgentDesktopResult {
	const { agentDir, platform, arch, binaryName, binaryBytes, archiveSha256, signal } = params;
	const dDir = droneDir(agentDir);
	const binDir = managedAgentDesktopDir(agentDir);
	const finalPath = managedAgentDesktopBinaryPath(agentDir, platform);
	const metaPath = managedAgentDesktopMetaPath(agentDir);

	assertNotSymlinkIfExists(dDir);
	mkdirSync(dDir, { recursive: true, mode: 0o700 });
	assertNotSymlinkIfExists(binDir);
	mkdirSync(binDir, { recursive: true, mode: 0o700 });
	assertNotSymlinkIfExists(finalPath);
	assertNotSymlinkIfExists(metaPath);

	const tmpPath = join(binDir, `.${binaryName}.tmp.${randomBytes(8).toString("hex")}`);
	try {
		if (signal?.aborted) throw new NshHostError("UPDATE_ABORTED", "Computer Use download aborted");
		writeFileSync(tmpPath, binaryBytes, { flag: "wx", mode: 0o700 });
		if (platform !== "win32") chmodSync(tmpPath, 0o755);
		const binarySha256 = sha256Hex(readFileSync(tmpPath));
		renameSync(tmpPath, finalPath);
		const meta: AgentDesktopMeta = {
			schemaVersion: 1,
			version: AGENT_DESKTOP_VERSION,
			archiveSha256,
			binarySha256,
			platform,
			arch,
			installedAt: new Date().toISOString(),
		};
		atomicWriteFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
		const finalStat = lstatSync(finalPath);
		if (finalStat.isSymbolicLink() || !finalStat.isFile()) {
			throw new NshHostError("COMPUTER_USE_INSTALL_FAILED", "Installed binary verification failed");
		}
		return { binaryPath: finalPath, metaPath, meta };
	} catch (error) {
		safeUnlink(tmpPath);
		throw error;
	}
}

/**
 * Downloads, SHA-256 verifies, safely extracts, and atomically installs `agent-desktop` into
 * `~/.pi/agent/drone/bin/` alongside `agent-desktop.meta.json` (`0o600`).
 */
export async function installAgentDesktopBinary(
	options: InstallAgentDesktopOptions,
): Promise<InstallAgentDesktopResult> {
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const target = getAgentDesktopTarget(platform, arch);
	if (!target) {
		throw new NshHostError(
			"COMPUTER_USE_UNSUPPORTED_PLATFORM",
			`Unsupported platform/arch for managed agent-desktop: ${platform}/${arch}`,
		);
	}

	const expectedSha256 = (options.expectedSha256Override ?? target.sha256).toLowerCase();
	const downloadUrl = options.downloadUrlOverride ?? target.url;
	const now = options.now ?? Date.now;
	let lastState: ComputerUseInstallState | undefined;
	let lastPct: number | undefined;
	let lastEmitAt = -Infinity;
	const emitProgress = (progress: AgentDesktopInstallProgress): void => {
		const ts = now();
		const stageChanged = progress.state !== lastState;
		const pct = progress.progressPct;
		const boundary = pct === 0 || pct === 100;
		const pctChangedAfterWindow = pct !== lastPct && ts - lastEmitAt >= PROGRESS_THROTTLE_MS;
		if (!stageChanged && !boundary && !pctChangedAfterWindow) return;
		if (!stageChanged && pct === lastPct) return;
		lastState = progress.state;
		lastPct = pct;
		lastEmitAt = ts;
		options.onProgress?.(progress);
	};
	emitProgress({ state: "downloading", progressPct: 0 });

	const archiveBytes = await fetchAllowlistedBytes(downloadUrl, {
		fetchImpl: options.fetchImpl,
		allowLoopbackBaseUrl: options.allowLoopbackBaseUrl,
		maxBytes: MAX_AGENT_DESKTOP_ARCHIVE_BYTES,
		stallTimeoutMs: DOWNLOAD_STALL_TIMEOUT_MS,
		timeoutMs: DOWNLOAD_TOTAL_TIMEOUT_MS,
		signal: options.signal,
		onProgress: (loaded, total) => {
			const denom = total && total > 0 ? total : target.sizeBytes;
			const pct = Math.min(99, Math.max(0, Math.round((loaded / denom) * 100)));
			emitProgress({ state: "downloading", progressPct: pct });
		},
	});

	emitProgress({ state: "verifying", progressPct: 100 });
	const actualArchiveSha = sha256Hex(archiveBytes);
	if (!verifySha256Equal(actualArchiveSha, expectedSha256)) {
		throw new NshHostError(
			"COMPUTER_USE_SHA256_MISMATCH",
			`SHA-256 mismatch for ${target.archiveName}: expected ${expectedSha256}, got ${actualArchiveSha}`,
		);
	}

	const binaryBytes = extractAgentDesktopBinaryFromTarGz(archiveBytes, target.binaryName);
	const result = writeVerifiedManagedBinary({
		agentDir: options.agentDir,
		platform,
		arch,
		binaryName: target.binaryName,
		binaryBytes,
		archiveSha256: actualArchiveSha,
		signal: options.signal,
	});
	emitProgress({ state: "ready", progressPct: 100 });
	return result;
}

const MAX_MANAGED_BINARY_BYTES = 32 * 1024 * 1024;
const MAX_MANAGED_META_BYTES = 16 * 1024;

export function verifyManagedAgentDesktopBinary(
	agentDir: string,
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
):
	| { readonly status: "ok"; readonly command: string; readonly version: string }
	| { readonly status: "corrupted"; readonly error: string }
	| null {
	const binPath = managedAgentDesktopBinaryPath(agentDir, platform);
	const binInfo = lstatSync(binPath, { throwIfNoEntry: false });
	if (!binInfo) return null;
	for (const p of [droneDir(agentDir), managedAgentDesktopDir(agentDir), binPath]) {
		if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
			return { status: "corrupted", error: "Managed binary path is a symlink" };
		}
	}
	if (
		!binInfo.isFile() ||
		binInfo.nlink > 1 ||
		binInfo.size <= 0 ||
		binInfo.size > MAX_MANAGED_BINARY_BYTES ||
		(platform === "win32" && !binPath.toLowerCase().endsWith(".exe"))
	) {
		return { status: "corrupted", error: "Managed binary is not a valid standalone executable file" };
	}
	if (platform !== "win32") {
		try {
			accessSync(binPath, constants.X_OK);
		} catch {
			return { status: "corrupted", error: "Managed binary is not executable" };
		}
	}
	const metaPath = managedAgentDesktopMetaPath(agentDir);
	const metaInfo = lstatSync(metaPath, { throwIfNoEntry: false });
	if (
		!metaInfo ||
		metaInfo.isSymbolicLink() ||
		!metaInfo.isFile() ||
		metaInfo.nlink > 1 ||
		metaInfo.size > MAX_MANAGED_META_BYTES
	) {
		return { status: "corrupted", error: "Managed binary metadata is missing or invalid" };
	}
	const target = getAgentDesktopTarget(platform, arch);
	try {
		const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<AgentDesktopMeta>;
		if (
			meta.schemaVersion !== 1 ||
			meta.version !== AGENT_DESKTOP_VERSION ||
			meta.platform !== platform ||
			(target &&
				(meta.arch !== arch ||
					typeof meta.archiveSha256 !== "string" ||
					!verifySha256Equal(meta.archiveSha256, target.sha256))) ||
			typeof meta.binarySha256 !== "string" ||
			!verifySha256Equal(sha256Hex(readFileSync(binPath)), meta.binarySha256)
		) {
			return { status: "corrupted", error: "Managed binary metadata or SHA-256 verification failed" };
		}
		return { status: "ok", command: binPath, version: meta.version };
	} catch {
		return { status: "corrupted", error: "Failed to verify managed binary integrity" };
	}
}

export interface InstallerRuntimeSnapshot {
	readonly state: ComputerUseInstallState;
	readonly progressPct?: number;
	readonly error?: string;
}

export class AgentDesktopInstallerManager {
	private inFlight: Promise<InstallAgentDesktopResult> | null = null;
	private controller: AbortController | null = null;
	private snapshot: InstallerRuntimeSnapshot = { state: "missing" };

	getSnapshot(): InstallerRuntimeSnapshot {
		return this.snapshot;
	}

	async install(
		options: Omit<InstallAgentDesktopOptions, "signal">,
		onStateChange?: (snap: InstallerRuntimeSnapshot) => void,
	): Promise<InstallAgentDesktopResult> {
		if (this.inFlight) return this.inFlight;
		const controller = new AbortController();
		this.controller = controller;
		const update = (snap: InstallerRuntimeSnapshot) => {
			this.snapshot = snap;
			onStateChange?.(snap);
		};
		const task = installAgentDesktopBinary({
			...options,
			signal: controller.signal,
			onProgress: (p) => {
				update({ state: p.state, ...(p.progressPct !== undefined ? { progressPct: p.progressPct } : {}) });
				options.onProgress?.(p);
			},
		})
			.then((res) => {
				update({ state: "ready", progressPct: 100 });
				return res;
			})
			.catch((error: unknown) => {
				const msg = error instanceof Error ? error.message : String(error);
				const aborted = error instanceof NshHostError && error.code === "UPDATE_ABORTED";
				update({ state: aborted ? "missing" : "error", ...(aborted ? {} : { error: msg }) });
				throw error;
			})
			.finally(() => {
				if (this.controller === controller) this.controller = null;
				if (this.inFlight === task) this.inFlight = null;
			});
		this.inFlight = task;
		return task;
	}

	cancel(): boolean {
		if (!this.controller) return false;
		this.controller.abort();
		this.snapshot = { state: "missing" };
		return true;
	}
}
