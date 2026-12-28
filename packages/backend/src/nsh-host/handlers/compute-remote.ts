import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import type { HostProfile } from "@drone/compute";
import { listRemoteDir, mkdirRemote, pullRemoteFile, readRemoteFile } from "../../compute/remote-fs";
import { createVaultCredentialProvider, hostNeedsSsh2 } from "../../compute/ssh-credential-provider";
import { discoverLocalSsh } from "../../compute/ssh-discovery";
import { dailyWorkspaceDir } from "../../memory/placement";
import { canonical, createProjectRoster } from "../../project/project-roster";
import { projectRootAsync, protectedRootReason } from "../../project/project-space";
import { privateState } from "../state";
import { type ComputeHostAuthType, type NshHostContext, NshHostError, type RpcHandler } from "../types";

const isLocalName = (value: string) => value.trim().toLowerCase() === "local";

function asObj(raw: unknown, label: string): Record<string, unknown> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new NshHostError("INVALID_ARGS", `${label} payload is required`);
	return raw as Record<string, unknown>;
}

async function resolveRemoteHost(
	ctx: NshHostContext,
	rawHostId: unknown,
): Promise<{ profile: HostProfile; preferSsh2: boolean; defaultDir?: string }> {
	const hostId = typeof rawHostId === "string" ? rawHostId.trim() : "";
	if (!hostId || isLocalName(hostId)) throw new NshHostError("INVALID_ARGS", "Remote hostId is required");
	const [profile, sharedHost] = await Promise.all([
		ctx.backend.compute?.getHost(hostId),
		ctx.backend.computeAdapter?.getHost(hostId),
	]);
	if (!profile || sharedHost?.kind === "local" || isLocalName(profile.host) || isLocalName(profile.alias))
		throw new NshHostError("NOT_FOUND", "Remote compute host not found");
	const authMap = await privateState<Record<string, ComputeHostAuthType>>(
		ctx,
		"compute-host-auth",
		() => ({}),
	)
		.read()
		.catch(() => ({}) as Record<string, ComputeHostAuthType>);
	const preferSsh2 = await hostNeedsSsh2(hostId, ctx.backend.extensionCredentials, authMap[hostId]);
	return { profile, preferSsh2, defaultDir: sharedHost?.workspaceRoot };
}

async function assertTrustedRegisteredProject(ctx: NshHostContext, rawProjectDir: unknown): Promise<string> {
	if (typeof rawProjectDir !== "string" || !rawProjectDir.trim())
		throw new NshHostError("INVALID_ARGS", "projectDir is required");
	let root: string;
	try {
		root = await projectRootAsync(rawProjectDir.trim());
	} catch {
		throw new NshHostError("INVALID_PATH", "Invalid projectDir");
	}
	const home = realpathSync.native(homedir());
	if (protectedRootReason(root, home, canonical(dailyWorkspaceDir(home))))
		throw new NshHostError("INVALID_PATH", "Protected project root");
	if (ctx.backend.projectTrust?.read(root).trusted !== true)
		throw new NshHostError("UNTRUSTED", "Project is not trusted");
	const roster = createProjectRoster({
		agentDir: ctx.agentDir,
		listSessionCwds: async () => ((await ctx.backend.sessions?.listAllSessions()) ?? []).map((m) => m.cwd),
	});
	if (!(await roster.isRegistered(root))) throw new NshHostError("INVALID_PATH", "Project is not registered");
	return root;
}

export function createComputeRemoteHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const credentials = () => createVaultCredentialProvider(ctx.backend.extensionCredentials);
	return {
		"compute.discoverLocalSsh": () => discoverLocalSsh(),
		"compute.listRemoteDir": async (rawInput) => {
			const input = asObj(rawInput, "listRemoteDir");
			const { profile, preferSsh2, defaultDir } = await resolveRemoteHost(ctx, input.hostId);
			const path = typeof input.path === "string" && input.path.trim() ? input.path : defaultDir;
			return await listRemoteDir(profile, path, {
				agentDir: ctx.agentDir,
				credentials: credentials(),
				preferSsh2,
			});
		},
		"compute.readRemoteFile": async (rawInput) => {
			const input = asObj(rawInput, "readRemoteFile");
			const { profile, preferSsh2 } = await resolveRemoteHost(ctx, input.hostId);
			if (typeof input.path !== "string" || !input.path.trim())
				throw new NshHostError("INVALID_ARGS", "Remote file path is required");
			const maxBytes = typeof input.maxBytes === "number" ? input.maxBytes : undefined;
			return await readRemoteFile(profile, input.path, maxBytes, {
				agentDir: ctx.agentDir,
				credentials: credentials(),
				preferSsh2,
			});
		},
		"compute.pullRemoteFile": async (rawInput) => {
			const input = asObj(rawInput, "pullRemoteFile");
			const { profile, preferSsh2 } = await resolveRemoteHost(ctx, input.hostId);
			if (typeof input.remotePath !== "string" || !input.remotePath.trim())
				throw new NshHostError("INVALID_ARGS", "remotePath is required");
			const projectDir = await assertTrustedRegisteredProject(ctx, input.projectDir);
			const localRelPath = typeof input.localRelPath === "string" ? input.localRelPath : undefined;
			return await pullRemoteFile(
				profile,
				{ remotePath: input.remotePath, projectDir, localRelPath },
				{
					agentDir: ctx.agentDir,
					credentials: credentials(),
					preferSsh2,
				},
			);
		},
		"compute.mkdirRemote": async (rawInput) => {
			const input = asObj(rawInput, "mkdirRemote");
			const { profile, preferSsh2 } = await resolveRemoteHost(ctx, input.hostId);
			if (typeof input.path !== "string" || !input.path.trim())
				throw new NshHostError("INVALID_ARGS", "Remote directory path is required");
			return await mkdirRemote(profile, input.path, {
				agentDir: ctx.agentDir,
				credentials: credentials(),
				preferSsh2,
			});
		},
	};
}
