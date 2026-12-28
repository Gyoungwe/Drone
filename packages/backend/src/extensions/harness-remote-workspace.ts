import { type ComputeHost, type ProjectMeta, validateRemoteDirPath } from "@drone/shared";

export const REMOTE_WORKSPACE_SECTION = "drone-remote-workspace";

export interface RemoteWorkspaceBinding {
	readonly hostId: string;
	readonly remoteDir: string;
	readonly hostname?: string;
	readonly username?: string;
}

export type ResolveRemoteWorkspaceFn = (
	cwd: string,
) => Promise<RemoteWorkspaceBinding | null> | RemoteWorkspaceBinding | null;

/** Compact ~35-token stable section so prompt prefix caching stays intact. */
export function formatRemoteWorkspaceSection(binding: RemoteWorkspaceBinding): string {
	const targetParts = [binding.username ? `${binding.username}@` : "", binding.hostname ?? ""].join("");
	const targetHint =
		targetParts && binding.hostname && binding.hostname !== binding.hostId ? ` (${targetParts})` : "";
	return [
		"[Remote Workspace]",
		`Default compute host: ${binding.hostId}${targetHint}`,
		`Bound remote directory: ${binding.remoteDir}`,
		"Use this host and directory by default for remote compute, SSH commands, and file transfers unless the user requests another target.",
	].join("\n");
}

function promptSectionsOf(event: unknown): Record<string, string> | undefined {
	if (!event || typeof event !== "object") return undefined;
	const opts = (event as { systemPromptOptions?: unknown }).systemPromptOptions;
	if (!opts || typeof opts !== "object") return undefined;
	const sections = (opts as { sections?: unknown }).sections;
	return sections && typeof sections === "object" && !Array.isArray(sections)
		? (sections as Record<string, string>)
		: undefined;
}

/**
 * Injects or clears `event.systemPromptOptions.sections["drone-remote-workspace"]`
 * at `before_agent_start` for trusted projects with a valid registered remote binding.
 */
export async function applyRemoteWorkspaceSection(
	event: unknown,
	session: { readonly cwd: string; readonly projectTrusted: boolean },
	resolve?: ResolveRemoteWorkspaceFn,
): Promise<void> {
	const sections = promptSectionsOf(event);
	if (!sections) return;
	if (!session.projectTrusted || !resolve) {
		delete sections[REMOTE_WORKSPACE_SECTION];
		return;
	}
	let binding: RemoteWorkspaceBinding | null = null;
	try {
		binding = await resolve(session.cwd);
	} catch {
		delete sections[REMOTE_WORKSPACE_SECTION];
		return;
	}
	if (binding?.hostId && binding.remoteDir) {
		sections[REMOTE_WORKSPACE_SECTION] = formatRemoteWorkspaceSection(binding);
	} else {
		delete sections[REMOTE_WORKSPACE_SECTION];
	}
}

export function createRemoteWorkspaceResolver(deps: {
	readonly readProjectMeta: (cwd: string) => Promise<ProjectMeta>;
	readonly listHosts: () => Promise<readonly ComputeHost[]>;
}): ResolveRemoteWorkspaceFn {
	return async (cwd: string): Promise<RemoteWorkspaceBinding | null> => {
		const meta = await deps.readProjectMeta(cwd).catch(() => ({}) as ProjectMeta);
		if (!meta.defaultHost || !meta.remoteDir) return null;
		let remoteDir: string;
		try {
			remoteDir = validateRemoteDirPath(meta.remoteDir);
		} catch {
			return null;
		}
		const hosts = await deps.listHosts().catch(() => [] as readonly ComputeHost[]);
		const host = hosts.find((h) => h.id === meta.defaultHost && h.kind !== "local");
		if (!host) return null;
		return {
			hostId: host.id,
			remoteDir,
			...(host.endpoint ? { hostname: host.endpoint } : {}),
			...(host.user ? { username: host.user } : {}),
		};
	};
}
