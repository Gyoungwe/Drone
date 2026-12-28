import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComputeHost } from "@drone/shared";
import type { RemoteBindingUpdatedEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import { describe, expect, it, vi } from "vitest";
import {
	buildLabToolsSshHosts,
	extractAutoBindFromSshActivity,
	tryAutoBindRemoteWorkspace,
} from "../../compute/remote-binding-wiring";
import {
	applyRemoteWorkspaceSection,
	createRemoteWorkspaceResolver,
	REMOTE_WORKSPACE_SECTION,
} from "../../extensions/harness-remote-workspace";
import { createProjectRoster } from "../../project/project-roster";
import { createProjectSpaceService } from "../../project/project-space";
import { StorageRegistry } from "../../storage/registry";
import { isAllowedMobileRpc } from "../mobile-gateway/policy";
import { createProjectOps } from "./projects";

const SAMPLE_HOSTS: ComputeHost[] = [
	{
		id: "hpc-01",
		alias: "hpc-01",
		displayName: "BioHPC",
		kind: "scheduler",
		endpoint: "hpc.example.edu",
		user: "bio",
		workspaceRoot: "/scratch/bio",
		authState: "ready",
		managed: true,
		health: { status: "healthy" },
		capabilities: [],
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	},
];

async function createBindingFixture() {
	const root = await mkdtemp(join(tmpdir(), "drone-remote-bind-"));
	const agentDir = join(root, "agent");
	const projectDir = join(root, "proj-alpha");
	const fakeHome = join(root, "home");
	await mkdir(agentDir, { recursive: true });
	await mkdir(projectDir, { recursive: true });
	await mkdir(fakeHome, { recursive: true });
	const roster = createProjectRoster({ agentDir, listSessionCwds: async () => [] });
	await roster.add(projectDir);
	const space = createProjectSpaceService({
		isTrusted: () => true,
		isRegistered: roster.isRegistered,
		listHostIds: async () => SAMPLE_HOSTS.map((h) => h.id),
		storage: new StorageRegistry(),
		home: fakeHome,
		dailyDir: join(fakeHome, ".drone", "daily"),
	});
	return { root, agentDir, projectDir, space };
}

describe("silent auto-binding on SSH activity", () => {
	it("auto-binds on SSH activity without overwriting an existing manual binding", async () => {
		const { root, projectDir, space } = await createBindingFixture();
		try {
			const emitted: RemoteBindingUpdatedEvent[] = [];
			const extracted = extractAutoBindFromSshActivity({
				host: "hpc-01",
				remoteDir: "/scratch/bio/run1",
				cwd: projectDir,
				status: "healthy",
			});
			if (!extracted) throw new Error("Expected extracted auto-bind payload");
			const deps = {
				listComputeHosts: async () => SAMPLE_HOSTS,
				projectSpace: space,
				isProjectTrusted: () => true,
				resolveSessionCwd: async () => undefined,
				emitBindingUpdated: (ev: RemoteBindingUpdatedEvent) => emitted.push(ev),
			};
			expect(await tryAutoBindRemoteWorkspace(deps, extracted)).toBe(true);
			expect(emitted[0]?.remoteBinding).toEqual({
				hostId: "hpc-01",
				remoteDir: "/scratch/bio/run1",
				source: "auto",
			});

			await space.set(projectDir, {
				defaultHost: "hpc-01",
				remoteDir: "/scratch/bio/manual-dir",
				remoteBindingSource: "manual",
			});
			expect(
				await tryAutoBindRemoteWorkspace(deps, {
					host: "hpc-01",
					remoteDir: "/scratch/bio/other",
					cwd: projectDir,
				}),
			).toBe(false);
			expect((await space.get(projectDir)).remoteDir).toBe("/scratch/bio/manual-dir");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("ops.setProjectRemoteBinding and pi-lab-tools:ssh-hosts/v1", () => {
	it("sets, broadcasts, enriches ssh-hosts, and clears project remote binding", async () => {
		const { root, agentDir, projectDir, space } = await createBindingFixture();
		try {
			const hostEvents: unknown[] = [];
			const projOps = createProjectOps({
				agentDir,
				defaultCwd: projectDir,
				workspaceRoots: new Set([projectDir]),
				projectSpace: space,
				backend: {
					projectTrust: {
						read: () => ({ trusted: true, decision: true }),
						store: { get: () => true, set: vi.fn() },
					} as unknown as NonNullable<Parameters<typeof createProjectOps>[0]["backend"]["projectTrust"]>,
					computeAdapter: {
						listHosts: async () => SAMPLE_HOSTS,
					} as unknown as NonNullable<Parameters<typeof createProjectOps>[0]["backend"]["computeAdapter"]>,
				},
				emitEvent: (ev) => hostEvents.push(ev),
			});
			const listed = (await projOps["ops.listProjects"]?.()) as Array<{ id: string; cwd: string }>;
			const projectId = listed[0]?.id ?? projectDir;
			const updated = (await projOps["ops.setProjectRemoteBinding"]?.(projectId, {
				hostId: "hpc-01",
				remoteDir: "/scratch/bio/manual-dir",
			})) as { remoteBinding?: { hostId: string; remoteDir: string; source?: string } };
			expect(updated.remoteBinding).toEqual({
				hostId: "hpc-01",
				remoteDir: "/scratch/bio/manual-dir",
				source: "manual",
			});
			expect(hostEvents).toContainEqual({
				type: "remote_binding_updated",
				projectId,
				projectDir: listed[0]?.cwd,
				remoteBinding: { hostId: "hpc-01", remoteDir: "/scratch/bio/manual-dir", source: "manual" },
			});
			const sshHosts = await buildLabToolsSshHosts(
				async () => SAMPLE_HOSTS,
				(cwd) => space.get(cwd),
				projectDir,
			);
			expect(sshHosts[0]).toMatchObject({
				alias: "hpc-01",
				workspaceRoot: "/scratch/bio",
				projectDefault: true,
				projectRemoteDir: "/scratch/bio/manual-dir",
			});
			const cleared = (await projOps["ops.setProjectRemoteBinding"]?.(projectId, null)) as {
				remoteBinding?: unknown;
			};
			expect(cleared.remoteBinding).toBeUndefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("drone-host [Remote Workspace] prompt injection", () => {
	it("injects [Remote Workspace] section at before_agent_start only for trusted projects", async () => {
		const { root, projectDir, space } = await createBindingFixture();
		try {
			await space.set(projectDir, {
				defaultHost: "hpc-01",
				remoteDir: "/scratch/bio/manual-dir",
				remoteBindingSource: "manual",
			});
			const resolver = createRemoteWorkspaceResolver({
				readProjectMeta: (cwd) => space.get(cwd),
				listHosts: async () => SAMPLE_HOSTS,
			});
			const trustedSections: Record<string, string> = {};
			await applyRemoteWorkspaceSection(
				{ systemPromptOptions: { sections: trustedSections } },
				{ cwd: projectDir, projectTrusted: true },
				resolver,
			);
			expect(trustedSections[REMOTE_WORKSPACE_SECTION]).toContain("[Remote Workspace]");
			expect(trustedSections[REMOTE_WORKSPACE_SECTION]).toContain("/scratch/bio/manual-dir");

			const untrustedSections: Record<string, string> = {};
			await applyRemoteWorkspaceSection(
				{ systemPromptOptions: { sections: untrustedSections } },
				{ cwd: projectDir, projectTrusted: false },
				resolver,
			);
			expect(untrustedSections[REMOTE_WORKSPACE_SECTION]).toBeUndefined();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("mobile gateway fail-closed RPC policy for Item #668 methods", () => {
	it("blocks sensitive remote & host-binding RPC methods in both readonly and collaborate modes", () => {
		const blocked = [
			"compute.discoverLocalSsh",
			"ops.setProjectRemoteBinding",
			"compute.mkdirRemote",
			"compute.pullRemoteFile",
		];
		for (const method of blocked) {
			expect(isAllowedMobileRpc("readonly", method)).toBe(false);
			expect(isAllowedMobileRpc("collaborate", method)).toBe(false);
		}
	});
});
