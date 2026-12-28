import { posix } from "node:path";
import { type ComputeHost, type ProjectMeta, validateRemoteDirPath } from "@drone/shared";
import type { RemoteBindingUpdatedEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import { createProjectRoster } from "../project/project-roster";
import { createProjectSpaceService, type ProjectSpaceService } from "../project/project-space";
import type { StorageRegistry } from "../storage/registry";
import type { SshHostEntry } from "./ssh-host-config";

const HEALTHY_STATUSES = new Set(["healthy", "online", "ok", "connected", "reachable"]);

export interface RemoteBindingWiringDeps {
	readonly listComputeHosts: () => Promise<readonly ComputeHost[]>;
	readonly projectSpace: Pick<ProjectSpaceService, "get" | "set">;
	readonly isProjectTrusted: (cwd: string) => boolean;
	readonly resolveSessionCwd: (sessionId: string) => Promise<string | undefined>;
	readonly emitBindingUpdated: (event: RemoteBindingUpdatedEvent) => void;
}

export async function buildLabToolsSshHosts(
	listComputeHosts: () => Promise<readonly ComputeHost[]>,
	readProjectMeta: (cwd: string) => Promise<ProjectMeta>,
	cwd?: string,
): Promise<SshHostEntry[]> {
	const [hosts, meta] = await Promise.all([
		listComputeHosts().catch(() => [] as readonly ComputeHost[]),
		cwd ? readProjectMeta(cwd).catch(() => ({}) as ProjectMeta) : Promise.resolve({} as ProjectMeta),
	]);
	return hosts
		.filter((host) => host.kind !== "local")
		.map((host) => {
			const isDefault = Boolean(meta.defaultHost && host.id === meta.defaultHost);
			return {
				alias: host.alias,
				displayName: host.displayName,
				kind: host.kind,
				...(host.platform ? { platform: host.platform } : {}),
				status: host.health.status,
				...(host.workspaceRoot ? { workspaceRoot: host.workspaceRoot } : {}),
				...(isDefault ? { projectDefault: true } : {}),
				...(isDefault && meta.remoteDir ? { projectRemoteDir: meta.remoteDir } : {}),
			};
		});
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
	for (const v of values) {
		if (typeof v === "string" && v.trim()) return v.trim();
	}
	return undefined;
}

export function extractAutoBindFromSshActivity(raw: unknown): {
	readonly host?: string;
	readonly remoteDir?: string;
	readonly cwd?: string;
	readonly sessionId?: string;
} | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	const status = typeof rec.status === "string" ? rec.status.toLowerCase() : "healthy";
	if (!HEALTHY_STATUSES.has(status)) return null;
	const rawHost = firstNonEmptyString(rec.host, rec.alias, rec.target);
	const host = rawHost?.includes("@") ? rawHost.split("@").pop()?.trim() : rawHost;
	const remoteDir = firstNonEmptyString(rec.remoteDir, rec.remoteCwd, rec.workingDir);
	if (!host || !remoteDir) return null;
	const cwd = firstNonEmptyString(rec.projectDir, rec.cwd);
	const sessionId = firstNonEmptyString(rec.sessionId);
	return { host, remoteDir, cwd, sessionId };
}

export function extractDirFromRemoteFilePath(remotePath: string): string | undefined {
	const trimmed = remotePath.trim();
	if (!trimmed) return undefined;
	const dir = posix.dirname(trimmed);
	if (!dir || dir === ".") return undefined;
	try {
		return validateRemoteDirPath(dir);
	} catch {
		return undefined;
	}
}

/**
 * Silently binds a trusted project's remote workspace on first successful SSH activity/transfer.
 * Never overwrites an existing manual or auto binding (`!meta.defaultHost && !meta.remoteDir`).
 */
export async function tryAutoBindRemoteWorkspace(
	deps: RemoteBindingWiringDeps,
	input: {
		readonly host?: string;
		readonly remoteDir?: string;
		readonly cwd?: string;
		readonly sessionId?: string;
	},
): Promise<boolean> {
	if (!input.host || !input.remoteDir) return false;
	let remoteDir: string;
	try {
		remoteDir = validateRemoteDirPath(input.remoteDir);
	} catch {
		return false;
	}
	const cwd = input.cwd ?? (input.sessionId ? await deps.resolveSessionCwd(input.sessionId) : undefined);
	if (!cwd || !deps.isProjectTrusted(cwd)) return false;
	const hosts = await deps.listComputeHosts().catch(() => [] as readonly ComputeHost[]);
	const matched = hosts.find(
		(h) => h.kind !== "local" && (h.id === input.host || h.alias === input.host || h.endpoint === input.host),
	);
	if (!matched) return false;
	const meta = await deps.projectSpace.get(cwd).catch(() => null);
	if (!meta || meta.defaultHost || meta.remoteDir) return false;
	try {
		await deps.projectSpace.set(cwd, {
			defaultHost: matched.id,
			remoteDir,
			remoteBindingSource: "auto",
		});
	} catch {
		return false;
	}
	deps.emitBindingUpdated({
		type: "remote_binding_updated",
		projectId: cwd,
		projectDir: cwd,
		remoteBinding: { hostId: matched.id, remoteDir, source: "auto" },
	});
	return true;
}

export function createBackendRemoteBindingWiring(deps: {
	readonly agentDir: string;
	readonly listComputeHosts: () => Promise<readonly ComputeHost[]>;
	readonly listSessionCwds: () => Promise<string[]>;
	readonly isProjectTrusted: (cwd: string) => boolean;
	readonly resolveSessionCwd: (sessionId: string) => Promise<string | undefined>;
	readonly storage: Pick<StorageRegistry, "registerDiscoveredRoot">;
}) {
	const listeners = new Set<(event: RemoteBindingUpdatedEvent) => void>();
	const roster = createProjectRoster({ agentDir: deps.agentDir, listSessionCwds: deps.listSessionCwds });
	const projectSpace = createProjectSpaceService({
		isTrusted: deps.isProjectTrusted,
		isRegistered: roster.isRegistered,
		listHostIds: async () => (await deps.listComputeHosts()).map((h) => h.id),
		storage: deps.storage,
	});
	const emitBindingUpdated = (event: RemoteBindingUpdatedEvent) => {
		for (const listener of listeners) listener(event);
	};
	const wiringDeps: RemoteBindingWiringDeps = {
		listComputeHosts: deps.listComputeHosts,
		projectSpace,
		isProjectTrusted: deps.isProjectTrusted,
		resolveSessionCwd: deps.resolveSessionCwd,
		emitBindingUpdated,
	};
	return {
		projectSpace,
		listSshHosts: (cwd?: string) =>
			buildLabToolsSshHosts(deps.listComputeHosts, (d) => projectSpace.get(d), cwd),
		onTransferSucceeded: (info: { host: string; remotePath: string; cwd?: string; sessionId?: string }) => {
			const remoteDir = extractDirFromRemoteFilePath(info.remotePath);
			if (remoteDir)
				void tryAutoBindRemoteWorkspace(wiringDeps, { ...info, remoteDir }).catch(() => undefined);
		},
		onSshActivity: (raw: unknown, hostCwd?: string) => {
			const extracted = extractAutoBindFromSshActivity(raw);
			if (!extracted) return;
			const target = hostCwd
				? { host: extracted.host, remoteDir: extracted.remoteDir, cwd: hostCwd }
				: extracted;
			void tryAutoBindRemoteWorkspace(wiringDeps, target).catch(() => undefined);
		},
		onRemoteBindingUpdated: (listener: (event: RemoteBindingUpdatedEvent) => void) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}
