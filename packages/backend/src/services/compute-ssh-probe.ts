import { execFile } from "node:child_process";
import type { HostProfile } from "@drone/compute";
import type { ComputeHost } from "@drone/shared";
import { resolveIdentityFile } from "../compute/ssh-host-config";
import { asRecord, isoTime, nonNegInt, own, positiveInt } from "./compute-host-projection";

export {
	capabilityNames,
	capabilityResources,
	defaultComputeHost,
	normalizePersistedHost,
	profileKind,
	projectRunnerProbeHost,
} from "./compute-host-projection";

export interface SshProbeExecResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}
export type SshProbeRunner = (args: readonly string[], timeoutMs: number) => Promise<SshProbeExecResult>;

export interface SshProbeSummary {
	readonly platform?: string;
	readonly arch?: string;
	readonly osName?: string;
	readonly cpuCores?: number;
	readonly memoryBytes?: number;
	readonly diskFreeBytes?: number;
	readonly diskUsedPct?: number;
	readonly checkedAt: string;
	readonly latencyMs: number;
}

export interface SshActivityEvent {
	readonly host: string;
	readonly alias: string;
	readonly endpoint?: string;
	readonly user?: string;
	readonly port?: number;
	readonly status: "healthy" | "offline";
	readonly observedAt: string;
	readonly details?: string;
	readonly platform?: string;
	readonly arch?: string;
	readonly cpuCores?: number;
	readonly memoryBytes?: number;
	readonly diskFreeBytes?: number;
}

const SSH_PROBE_TIMEOUT_MS = 15_000;
const HEALTHY_STATUSES = new Set(["healthy", "online", "ok", "connected", "reachable"]);
const OFFLINE_STATUSES = new Set(["unreachable", "offline", "error", "failed", "timeout"]);
const FORBIDDEN_HOST_KEYS = new Set(["__proto__", "constructor", "prototype", "local"]);
const CREDENTIAL_PATTERN = /(?:token|password|secret|private[_-]?key)\s*[=:]/iu;
const SSH_PROBE_COMMAND =
	'sh -lc \'printf "UNAME=%s\\n" "$(uname -sm 2>/dev/null || true)"; OS=$(grep -m1 "^PRETTY_NAME=" /etc/os-release 2>/dev/null | cut -d= -f2- | tr -d "\\""); printf "OS=%s\\n" "$OS"; CORES=$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || true); printf "CORES=%s\\n" "$CORES"; MEMKB=$(awk "/^MemTotal:/{print \\$2}" /proc/meminfo 2>/dev/null || true); printf "MEMKB=%s\\n" "$MEMKB"; DISK=$(df -Pk . 2>/dev/null | awk "NR==2{print \\$4,\\$5}" || true); printf "DISK=%s\\n" "$DISK"\'';

const firstStr = (...values: unknown[]): string | undefined =>
	values.find((v): v is string => typeof v === "string" && v.length > 0);

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

function isSafeSshToken(value: string, allowAt = false): boolean {
	if (!value || value.length > 253 || value.startsWith("-") || /\s/u.test(value) || hasControlChar(value))
		return false;
	if (!allowAt && value.includes("@")) return false;
	if (CREDENTIAL_PATTERN.test(value)) return false;
	if (allowAt && value.includes("@")) {
		const parts = value.split("@");
		if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0].startsWith("-") || parts[1].startsWith("-"))
			return false;
	}
	return true;
}

export function defaultOpenSshRunner(
	args: readonly string[],
	timeoutMs: number,
): Promise<SshProbeExecResult> {
	return new Promise((resolve) => {
		execFile(
			"ssh",
			[...args],
			{ timeout: timeoutMs, maxBuffer: 64 * 1024, encoding: "utf8" },
			(error, stdout, stderr) => {
				if (!error) return resolve({ stdout: stdout ?? "", stderr: stderr ?? "", exitCode: 0 });
				const err = error as NodeJS.ErrnoException & { code?: number | string };
				resolve({
					stdout: stdout ?? "",
					stderr: stderr || err.message || "SSH probe failed",
					exitCode: typeof err.code === "number" ? err.code : 1,
				});
			},
		);
	});
}

export function buildOpenSshProbeArgs(profile: HostProfile): string[] {
	const target = (profile.host || profile.alias).trim();
	if (!isSafeSshToken(target)) throw new Error(`Invalid SSH probe target: ${profile.alias}`);
	const args = [
		"-n",
		"-o",
		"BatchMode=yes",
		"-o",
		"RequestTTY=no",
		"-o",
		"ConnectTimeout=10",
		"-o",
		"ForwardAgent=no",
		"-o",
		"ClearAllForwardings=yes",
		"-o",
		"PermitLocalCommand=no",
	];
	if (profile.port !== undefined) {
		if (!Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535)
			throw new Error(`Invalid SSH port for ${profile.alias}`);
		args.push("-p", String(profile.port));
	}
	if (profile.username !== undefined) {
		const user = profile.username.trim();
		if (!isSafeSshToken(user)) throw new Error(`Invalid SSH username for ${profile.alias}`);
		args.push("-l", user);
	}
	if (profile.identityFile !== undefined) {
		const rawKey = profile.identityFile.trim();
		if (!rawKey || rawKey.startsWith("-") || hasControlChar(rawKey))
			throw new Error(`Invalid SSH identityFile for ${profile.alias}`);
		args.push("-i", resolveIdentityFile(rawKey));
	}
	if (profile.jumpHosts?.length) {
		const hops = profile.jumpHosts.flatMap((entry) => entry.split(",")).map((hop) => hop.trim());
		if (hops.length === 0 || hops.some((hop) => !isSafeSshToken(hop, true)))
			throw new Error(`Invalid SSH jumpHosts for ${profile.alias}`);
		args.push("-J", hops.join(","));
	}
	args.push("--", target, SSH_PROBE_COMMAND);
	return args;
}

export function parseSshProbeOutput(stdout: string): Omit<SshProbeSummary, "checkedAt" | "latencyMs"> {
	const kv = new Map<string, string>();
	for (const line of stdout.split(/\r?\n/u)) {
		const idx = line.indexOf("=");
		if (idx > 0) kv.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
	}
	const [rawPlatform, rawArch] = (kv.get("UNAME") ?? "").split(/\s+/u).filter(Boolean);
	const platform = rawPlatform?.slice(0, 64) || undefined;
	const arch = rawArch?.slice(0, 64) || undefined;
	const osName = (kv.get("OS") || platform || "").slice(0, 128) || undefined;
	const cpuCores = positiveInt(Number(kv.get("CORES")));
	const memKb = Number(kv.get("MEMKB"));
	const memoryBytes = Number.isFinite(memKb) && memKb > 0 ? Math.floor(memKb * 1024) : undefined;
	const [availRaw, pctRaw] = (kv.get("DISK") ?? "").split(/\s+/u).filter(Boolean);
	const availKb = Number(availRaw);
	const diskFreeBytes = Number.isFinite(availKb) && availKb >= 0 ? Math.floor(availKb * 1024) : undefined;
	const pctMatch = /^(\d+)%$/u.exec(pctRaw ?? "");
	const diskUsedPct = pctMatch && Number(pctMatch[1]) <= 100 ? Number(pctMatch[1]) : undefined;
	return {
		...(platform ? { platform } : {}),
		...(arch ? { arch } : {}),
		...(osName ? { osName } : {}),
		...(cpuCores !== undefined ? { cpuCores } : {}),
		...(memoryBytes !== undefined ? { memoryBytes } : {}),
		...(diskFreeBytes !== undefined ? { diskFreeBytes } : {}),
		...(diskUsedPct !== undefined ? { diskUsedPct } : {}),
	};
}

export function formatSshProbeDetails(summary: Omit<SshProbeSummary, "checkedAt" | "latencyMs">): string {
	const parts = ["SSH connected"];
	if (summary.osName) parts.push(summary.osName);
	if (summary.cpuCores) parts.push(`${summary.cpuCores} cores`);
	if (summary.memoryBytes) {
		const gib = summary.memoryBytes / 1024 ** 3;
		parts.push(gib >= 10 ? `${Math.round(gib)} GB RAM` : `${gib.toFixed(1)} GB RAM`);
	}
	if (summary.diskUsedPct !== undefined) parts.push(`disk ${summary.diskUsedPct}%`);
	return parts.join(" · ").slice(0, 512);
}

export async function probeHostViaOpenSsh(
	profile: HostProfile,
	runner: SshProbeRunner = defaultOpenSshRunner,
): Promise<SshProbeSummary> {
	const started = Date.now();
	const res = await runner(buildOpenSshProbeArgs(profile), SSH_PROBE_TIMEOUT_MS);
	const latencyMs = Math.max(0, Date.now() - started);
	if (res.exitCode !== 0) {
		throw new Error((res.stderr || res.stdout || "SSH connection failed").trim().slice(0, 400));
	}
	return { ...parseSshProbeOutput(res.stdout), checkedAt: new Date().toISOString(), latencyMs };
}

function mergeHostResources(
	existing: ComputeHost["resources"],
	patch: { cpuCores?: number; memoryBytes?: number; diskFreeBytes?: number },
): ComputeHost["resources"] {
	const next: NonNullable<ComputeHost["resources"]> = {
		...existing,
		...(patch.cpuCores !== undefined ? { cpuCores: patch.cpuCores } : {}),
		...(patch.memoryBytes !== undefined ? { memoryBytes: patch.memoryBytes } : {}),
		...(patch.diskFreeBytes !== undefined ? { diskFreeBytes: patch.diskFreeBytes } : {}),
	};
	return Object.keys(next).length > 0 ? next : undefined;
}

export function applySshProbeToHost(existing: ComputeHost, probe: SshProbeSummary): ComputeHost {
	const resources = mergeHostResources(existing.resources, probe);
	return {
		...existing,
		...(probe.platform ? { platform: probe.platform } : {}),
		...(probe.arch ? { arch: probe.arch } : {}),
		authState: "ready",
		health: {
			status: "healthy",
			checkedAt: probe.checkedAt,
			latencyMs: probe.latencyMs,
			details: formatSshProbeDetails(probe),
		},
		...(resources ? { resources } : {}),
		updatedAt: new Date().toISOString(),
	};
}

function sanitizeSshAlias(raw: string): string | null {
	const lower = raw.trim().toLowerCase();
	if (!lower || FORBIDDEN_HOST_KEYS.has(lower)) return null;
	const cleaned = raw
		.trim()
		.replaceAll(/[^A-Za-z0-9._-]+/gu, "-")
		.replaceAll(/^[^A-Za-z0-9]+|-+$/gu, "")
		.slice(0, 64);
	if (!cleaned || FORBIDDEN_HOST_KEYS.has(cleaned.toLowerCase())) return null;
	return cleaned;
}

function parseSshActivityProbe(rec: Record<string, unknown>) {
	const probe = asRecord(own(rec, "probe"));
	const cpuCores = positiveInt(own(probe, "cpuCores") ?? own(probe, "cores") ?? own(rec, "cpuCores"));
	const rawMemGb = own(probe, "memoryGb");
	const memGb =
		typeof rawMemGb === "number" && Number.isFinite(rawMemGb) && rawMemGb > 0 ? rawMemGb : undefined;
	const memoryBytes =
		nonNegInt(own(probe, "memoryBytes")) ?? (memGb ? Math.floor(memGb * 1024 ** 3) : undefined);
	const diskFreeBytes = nonNegInt(own(probe, "diskFreeBytes"));
	const platform = firstStr(own(probe, "platform"), own(rec, "platform"))?.slice(0, 64);
	const arch = firstStr(own(probe, "arch"))?.slice(0, 64);
	const osName = firstStr(own(probe, "osName"), own(probe, "os"));
	const rawPct = own(probe, "diskUsedPct");
	const diskUsedPct =
		typeof rawPct === "number" && Number.isFinite(rawPct) && rawPct >= 0 && rawPct <= 100
			? rawPct
			: undefined;
	return { probe, cpuCores, memoryBytes, diskFreeBytes, platform, arch, osName, diskUsedPct };
}

export function parseSshActivityEvent(raw: unknown): SshActivityEvent | null {
	const rec = asRecord(raw);
	const version = own(rec, "v");
	if (version !== undefined && version !== 1) return null;
	const trimmed = firstStr(own(rec, "host"), own(rec, "alias"), own(rec, "target"))?.trim() ?? "";
	if (!trimmed) return null;
	const atIdx = trimmed.indexOf("@");
	const hostPart = (atIdx >= 0 ? trimmed.slice(atIdx + 1) : trimmed).trim();
	const userFromHost = atIdx > 0 ? trimmed.slice(0, atIdx).trim() : undefined;
	if (!isSafeSshToken(hostPart)) return null;
	const alias = sanitizeSshAlias(hostPart);
	if (!alias) return null;
	const rawStatusVal = own(rec, "status");
	const rawStatus = typeof rawStatusVal === "string" ? rawStatusVal.toLowerCase() : "healthy";
	if (rawStatusVal !== undefined && !HEALTHY_STATUSES.has(rawStatus) && !OFFLINE_STATUSES.has(rawStatus))
		return null;
	const status: "healthy" | "offline" = OFFLINE_STATUSES.has(rawStatus) ? "offline" : "healthy";
	const rawEndpoint = firstStr(own(rec, "endpoint"), own(rec, "hostname"), hostPart)?.trim() ?? hostPart;
	const endpoint = (rawEndpoint.includes("@") ? rawEndpoint.split("@").pop() : rawEndpoint)?.trim();
	if (!endpoint || !isSafeSshToken(endpoint) || FORBIDDEN_HOST_KEYS.has(endpoint.toLowerCase())) return null;
	const rawUser = firstStr(own(rec, "user"), own(rec, "username"), userFromHost)?.trim();
	if (rawUser !== undefined && !isSafeSshToken(rawUser)) return null;
	const metrics = parseSshActivityProbe(rec);
	const details =
		firstStr(
			own(rec, "details"),
			status === "offline" ? own(rec, "error") : undefined,
			own(metrics.probe, "details"),
		)?.slice(0, 512) ??
		(status === "offline" ? `SSH unreachable (${hostPart})` : formatSshProbeDetails(metrics));
	const port = positiveInt(own(rec, "port"));
	return {
		host: hostPart,
		alias,
		endpoint,
		...(rawUser ? { user: rawUser } : {}),
		...(port && port <= 65535 ? { port } : {}),
		status,
		observedAt: isoTime(own(rec, "observedAt") ?? own(rec, "checkedAt")),
		details,
		...(metrics.platform ? { platform: metrics.platform } : {}),
		...(metrics.arch ? { arch: metrics.arch } : {}),
		...(metrics.cpuCores !== undefined ? { cpuCores: metrics.cpuCores } : {}),
		...(metrics.memoryBytes !== undefined ? { memoryBytes: metrics.memoryBytes } : {}),
		...(metrics.diskFreeBytes !== undefined ? { diskFreeBytes: metrics.diskFreeBytes } : {}),
	};
}

export function applySshActivityToHost(existing: ComputeHost, event: SshActivityEvent): ComputeHost {
	const resources = mergeHostResources(existing.resources, event);
	const { errorCode: _prevErrorCode, ...baseHealth } = existing.health;
	return {
		...existing,
		...(event.platform ? { platform: event.platform } : {}),
		...(event.arch ? { arch: event.arch } : {}),
		authState: event.status === "healthy" ? "ready" : existing.authState,
		health: {
			...baseHealth,
			status: event.status,
			checkedAt: event.observedAt,
			...(event.details ? { details: event.details } : {}),
			...(event.status === "offline" ? { errorCode: "ssh_unreachable" } : {}),
		},
		...(resources ? { resources } : {}),
		updatedAt: new Date().toISOString(),
	};
}
