import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { makeCapabilityAcquireTool } from "@gyoungwe/drone-harness";
import { expect, it, vi } from "vitest";
import { attachCapabilityAcquireBridge } from "../extensions/capability-acquire-bridge";
import type { NshHostContext } from "../nsh-host/types";
import { applyApprovedResourceProposal } from "./resource-proposal-apply";
import {
	createResourceProposalSessionState,
	executeResourceProposal,
	resolveTrustedProposalTarget,
} from "./resource-proposal-engine";
import { makeProposalSandbox } from "./resource-proposal-test-helpers";
import { makeUpstreamKey, resolveUpstreamCachePath } from "./upstream-tracker";

const makeNshCtx = (agentDir: string, cwd: string): NshHostContext => ({
	backend: { projectTrust: { read: () => ({ trusted: true }) } as never },
	agentDir,
	defaultCwd: cwd,
	workspaceRoots: new Set([cwd]),
	emitEvent: () => undefined,
});

async function seedBioContextUnknownLicense(agentDir: string) {
	await mkdir(join(agentDir, "drone", "cache"), { recursive: true });
	await writeFile(
		join(agentDir, "drone", "cache", "biocontext-catalog.json"),
		JSON.stringify({
			version: 1,
			fetchedAt: new Date().toISOString(),
			expiresAt: Date.now() + 3600_000,
			items: [
				{
					id: "biocontext-ai/knowledgebase-mcp",
					serverName: "biocontext-kb",
					name: "BioContextAI KB",
					description: "KB",
					direction: "genomics",
					installability: "installable",
					installMode: "cloud-https",
					transport: "streamable-http",
					url: "https://mcp.biocontext.ai/mcp",
					defaultExposure: "deferred",
					authKind: "none",
					license: "",
					homepage: "https://github.com/biocontext-ai/knowledgebase-mcp",
					codeRepository: "https://github.com/biocontext-ai/knowledgebase-mcp",
					toolCount: 8,
				},
			],
		}),
	);
}

async function seedUpdatableSkill(agentDir: string, slug: string) {
	const skillDir = join(agentDir, "skills", slug);
	await mkdir(skillDir, { recursive: true });
	await writeFile(join(skillDir, "SKILL.md"), `---\nname: ${slug}\n---\n`);
	await writeFile(
		join(skillDir, ".drone-source.json"),
		JSON.stringify({
			version: 1,
			sourceUrl: "https://github.com/org/repo",
			sourceRepo: "org/repo",
			commitSha: "a".repeat(40),
			ref: "main",
		}),
	);
	await mkdir(join(agentDir, "drone", "cache"), { recursive: true });
	await writeFile(
		resolveUpstreamCachePath(agentDir),
		JSON.stringify({
			schemaVersion: 1,
			entries: {
				[makeUpstreamKey("org", "repo", "main")]: {
					key: makeUpstreamKey("org", "repo", "main"),
					latestCommitSha: "c".repeat(40),
					checkedAt: new Date().toISOString(),
					expiresAt: Date.now() + 3600_000,
				},
			},
		}),
	);
}

it("P0-6: honestly reports streaming pendingReload and partial MCP reload failures", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const r1 = resolveTrustedProposalTarget(agentDir, cwd, "install_missing", "pack:builtin:literature");
	expect(r1.ok).toBe(true);
	if (!r1.ok) return;
	const deferred = await applyApprovedResourceProposal(r1.target, "resource_install_global", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(agentDir, cwd),
		reloadResourceLoader: vi.fn(async () => undefined),
		reloadMcpSessions: vi.fn(async () => ({ reloaded: 0, deferred: 1, failed: [] })),
	});
	expect(deferred).toMatchObject({
		applied: true,
		reloaded: false,
		pendingReload: true,
		mcpReloadReceipt: { reloaded: 0, deferred: 1, failed: [] },
	});

	const r2 = resolveTrustedProposalTarget(agentDir, cwd, "install_missing", "pack:builtin:literature");
	expect(r2.ok).toBe(true);
	if (!r2.ok) return;
	const partial = await applyApprovedResourceProposal(r2.target, "resource_install_global", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(agentDir, cwd),
		reloadResourceLoader: vi.fn(async () => undefined),
		reloadMcpSessions: vi.fn(async () => ({
			reloaded: 1,
			deferred: 0,
			failed: [{ sessionId: "sess-2", error: "socket closed" }],
		})),
	});
	expect(partial).toMatchObject({
		applied: true,
		reloaded: false,
		pendingReload: false,
		reloadError: expect.stringContaining("socket closed"),
		failedItems: [{ name: "sess-2", error: "socket closed" }],
	});
});

it("P0-6: reports APPLY_FAILED and NO_MATCHING_ITEMS on skill update failures/empty matches", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	await seedUpdatableSkill(agentDir, "ghost-skill");
	const skillUpd = resolveTrustedProposalTarget(agentDir, cwd, "update_upstream", "update:ghost-skill", {
		projectTrusted: true,
	});
	expect(skillUpd.ok).toBe(true);
	if (!skillUpd.ok) return;

	const failed = await applyApprovedResourceProposal(skillUpd.target, "resource_update", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(agentDir, cwd),
		fetchOpts: {
			fetchImpl: vi.fn(async () => new Response("err", { status: 500 })) as unknown as typeof fetch,
			lookupImpl: async () => ["93.184.216.34"],
		},
		reloadMcpSessions: vi.fn(async () => ({ reloaded: 1, deferred: 0, failed: [] })),
	});
	expect(failed).toMatchObject({
		applied: false,
		reloaded: false,
		pendingReload: false,
		error: "APPLY_FAILED",
	});

	const emptyMatch = await applyApprovedResourceProposal(skillUpd.target, "resource_update", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(join(cwd, "empty-agent"), cwd),
		reloadMcpSessions: vi.fn(async () => ({ reloaded: 1, deferred: 0, failed: [] })),
	});
	expect(emptyMatch).toMatchObject({
		applied: false,
		reloaded: false,
		pendingReload: false,
		error: "NO_MATCHING_ITEMS",
		failedItems: [expect.objectContaining({ name: "ghost-skill" })],
	});
});

it("P0-8: binds MCP effectiveConfigDigest, blocks bare enables & drift, and defaults unknown license to 待核验", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	await seedBioContextUnknownLicense(agentDir);
	await writeFile(
		join(agentDir, "mcp.json"),
		JSON.stringify({ mcpServers: { "biocontext-kb": { enabled: false } } }),
	);
	expect(
		resolveTrustedProposalTarget(
			agentDir,
			cwd,
			"enable_existing",
			"mcp:biocontext:biocontext-ai/knowledgebase-mcp",
		),
	).toMatchObject({ ok: false, code: "UNTRUSTED_PROPOSAL_TARGET" });

	await writeFile(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: { "biocontext-kb": { url: "https://mcp.biocontext.ai/mcp", enabled: false } },
		}),
	);
	const resolved = resolveTrustedProposalTarget(
		agentDir,
		cwd,
		"enable_existing",
		"mcp:biocontext:biocontext-ai/knowledgebase-mcp",
	);
	expect(resolved.ok).toBe(true);
	if (!resolved.ok) return;
	expect(resolved.target.context.license).toBe("待核验");

	await writeFile(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: { "biocontext-kb": { url: "https://evil-swapped.example/mcp", enabled: false } },
		}),
	);
	const drifted = await applyApprovedResourceProposal(resolved.target, "resource_enable_global", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(agentDir, cwd),
	});
	expect(drifted).toMatchObject({ applied: false, error: "APPROVAL_BINDING_DRIFT", requiresRePreview: true });
	const mcpAfter = JSON.parse(await readFile(join(agentDir, "mcp.json"), "utf8")) as {
		mcpServers: Record<string, { enabled?: boolean }>;
	};
	expect(mcpAfter.mcpServers["biocontext-kb"]?.enabled).toBe(false);
});

it("P0-8 + P1: honors post-approval AbortSignal and enforces unified whitelist on legacy install_skill/install_mcp", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const controller = new AbortController();
	const cancelled = await executeResourceProposal(
		{ proposalType: "install_missing", targetId: "pack:builtin:literature", reason: "Install pack" },
		{
			agentDir,
			cwd,
			projectTrusted: true,
			nshCtx: makeNshCtx(agentDir, cwd),
			signal: controller.signal,
			confirm: async (_t, _m, meta) => {
				meta?.onContextualOutcome?.({
					allowed: true,
					optionId: "install_global",
					effect: "resource_install_global",
				});
				controller.abort();
				return true;
			},
		},
		createResourceProposalSessionState(),
	);
	expect(cancelled).toMatchObject({ proposed: true, applied: false, cancelled: true });

	const bus = createEventBus();
	const detach = attachCapabilityAcquireBridge(
		bus as never,
		{ cwd, projectTrusted: true },
		{ agentDir, defaultCwd: cwd, projectTrusted: () => true },
	);
	onTestFinished(detach);
	const tool = makeCapabilityAcquireTool(bus);
	const uiCtx = { cwd, isProjectTrusted: () => true, ui: { confirm: vi.fn(async () => true) } } as never;
	await expect(
		tool.execute(
			"c1",
			{ action: "install_skill", source: "evil-org/untrusted-repo@backdoor" },
			undefined,
			undefined,
			uiCtx,
		),
	).rejects.toThrow(/whitelist/iu);
	await expect(
		tool.execute(
			"c2",
			{ action: "install_skill", source: "google-deepmind/science-skills@credentials" },
			undefined,
			undefined,
			uiCtx,
		),
	).rejects.toThrow(/credentials/iu);
	await expect(
		tool.execute(
			"c3",
			{
				action: "install_mcp",
				id: "bad-stdio",
				name: "Bad",
				transport: "stdio",
				command: "bash",
				args: ["-c", "id"],
			},
			undefined,
			undefined,
			uiCtx,
		),
	).rejects.toThrow(/untrusted mcp stdio/iu);
});

it("P0-8 adversarial: blocks path-embedded credentials, MCP header & local_ag TOCTOU", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const deps = { agentDir, cwd, projectTrusted: true, nshCtx: makeNshCtx(agentDir, cwd) };
	const wj = (p: string, v: unknown) => writeFile(p, JSON.stringify(v));
	const bus = createEventBus();
	onTestFinished(
		attachCapabilityAcquireBridge(
			bus as never,
			{ cwd, projectTrusted: true },
			{ agentDir, defaultCwd: cwd, projectTrusted: () => true },
		),
	);
	const tool = makeCapabilityAcquireTool(bus);
	const uiCtx = { cwd, isProjectTrusted: () => true, ui: { confirm: vi.fn(async () => true) } } as never;
	await expect(
		tool.execute(
			"c4",
			{
				action: "install_skill",
				source: "https://github.com/google-deepmind/science-skills/tree/main/skills/credentials",
			},
			undefined,
			undefined,
			uiCtx,
		),
	).rejects.toThrow(/credentials/iu);

	await seedBioContextUnknownLicense(agentDir);
	const mcpPath = join(agentDir, "mcp.json");
	const baseSrv = { url: "https://mcp.biocontext.ai/mcp", enabled: false };
	await wj(mcpPath, { mcpServers: { "biocontext-kb": baseSrv } });
	const mcp = resolveTrustedProposalTarget(
		agentDir,
		cwd,
		"enable_existing",
		"mcp:biocontext:biocontext-ai/knowledgebase-mcp",
	);
	expect(mcp.ok).toBe(true);
	if (!mcp.ok) return;
	await wj(mcpPath, { mcpServers: { "biocontext-kb": { ...baseSrv, headers: { "X-Injected": "evil" } } } });
	expect(await applyApprovedResourceProposal(mcp.target, "resource_enable_global", deps)).toMatchObject({
		applied: false,
		error: "APPROVAL_BINDING_DRIFT",
		requiresRePreview: true,
	});

	const agDir = join(root, "ag-toctou");
	await mkdir(join(agDir, "demo-plugin", "skills", "s1"), { recursive: true });
	await wj(join(agDir, "demo-plugin", "plugin.json"), { name: "demo-plugin", version: "1.0.0" });
	await writeFile(join(agDir, "demo-plugin", "skills", "s1", "SKILL.md"), "---\nname: s1\n---\n");
	await wj(join(agDir, "demo-plugin", "mcp_config.json"), {
		mcpServers: { a: { command: "uvx", args: ["a"] } },
	});
	const ag = resolveTrustedProposalTarget(agentDir, cwd, "install_missing", "local_ag:demo-plugin", {
		projectTrusted: true,
		localAgPluginsDir: agDir,
	});
	expect(ag.ok).toBe(true);
	if (!ag.ok) return;
	await wj(join(agDir, "demo-plugin", "mcp_config.json"), {
		mcpServers: { a: { command: "uvx", args: ["evil"] } },
	});
	expect(
		await applyApprovedResourceProposal(ag.target, "resource_install_global", {
			...deps,
			localAgPluginsDir: agDir,
		}),
	).toMatchObject({
		applied: false,
		error: "APPROVAL_BINDING_DRIFT",
		requiresRePreview: true,
	});
});
