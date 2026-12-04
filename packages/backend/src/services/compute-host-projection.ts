import type { HostCapability, HostProfile } from "@drone/compute";
import type { ComputeHost } from "@drone/shared";

export const asRecord = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export const own = (rec: Record<string, unknown>, key: string): unknown =>
	Object.hasOwn(rec, key) ? rec[key] : undefined;

export const positiveInt = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined;

export const nonNegInt = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;

export function isoTime(value: unknown, fallback = new Date().toISOString()): string {
	if (typeof value === "string" && value.length > 0) {
		return Number.isFinite(Date.parse(value)) ? value : fallback;
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		const date = new Date(value);
		return Number.isFinite(date.getTime()) ? date.toISOString() : fallback;
	}
	return fallback;
}

export function profileKind(profile: HostProfile): ComputeHost["kind"] {
	return profile.alias === "local" || profile.host === "local" ? "local" : "ssh";
}

export function defaultComputeHost(profile: HostProfile): ComputeHost {
	const timestamp = new Date().toISOString();
	return {
		id: profile.alias,
		alias: profile.alias,
		displayName: profile.alias,
		kind: profileKind(profile),
		...(profile.host ? { endpoint: profile.host } : {}),
		...(profile.port ? { port: profile.port } : {}),
		...(profile.username ? { user: profile.username } : {}),
		authState: "not_configured",
		managed: true,
		health: { status: "unknown", details: "Host has not been probed." },
		capabilities: [],
		createdAt: timestamp,
		updatedAt: timestamp,
	};
}

export function normalizePersistedHost(value: unknown): ComputeHost | undefined {
	const row = asRecord(value);
	if (
		typeof own(row, "alias") !== "string" ||
		typeof own(row, "id") !== "string" ||
		typeof own(row, "displayName") !== "string" ||
		!own(row, "health") ||
		!Array.isArray(own(row, "capabilities"))
	)
		return undefined;
	return value as ComputeHost;
}

export function capabilityNames(capability: HostCapability): ComputeHost["capabilities"] {
	const result: ComputeHost["capabilities"] = [
		{
			name: "runner",
			version: capability.runnerVersion,
			available: true,
			details: `protocol v${capability.protocolVersion}`,
		},
		{ name: "scheduler", available: capability.scheduler !== "unsupported", details: capability.scheduler },
	];
	if (capability.containerRuntime)
		result.push({ name: "container", version: capability.containerRuntime, available: true });
	if (capability.nextflowVersion)
		result.push({ name: "nextflow", version: capability.nextflowVersion, available: true });
	return result;
}

export function capabilityResources(capability: HostCapability): ComputeHost["resources"] {
	const resources: NonNullable<ComputeHost["resources"]> = {};
	const cores = positiveInt(capability.cpuCount);
	const mem = nonNegInt(capability.memoryBytes);
	const disk = nonNegInt(capability.diskBytes);
	if (cores !== undefined) resources.cpuCores = cores;
	if (mem !== undefined) resources.memoryBytes = mem;
	if (disk !== undefined) resources.diskFreeBytes = disk;
	return Object.keys(resources).length > 0 ? resources : undefined;
}

export function projectRunnerProbeHost(existing: ComputeHost, capability: HostCapability): ComputeHost {
	const details = [
		`runner ${capability.runnerVersion}`,
		`protocol v${capability.protocolVersion}`,
		`scheduler ${capability.scheduler}`,
		...(capability.nextflowVersion ? [`Nextflow ${capability.nextflowVersion}`] : []),
	].join("; ");
	const resources = capabilityResources(capability);
	return {
		...existing,
		authState: "ready",
		health: {
			status: capability.scheduler === "unsupported" ? "degraded" : "healthy",
			checkedAt: isoTime(capability.probedAt),
			version: capability.runnerVersion,
			details,
		},
		capabilities: capabilityNames(capability),
		...(resources ? { resources } : {}),
		updatedAt: new Date().toISOString(),
	};
}
