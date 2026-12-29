import { existsSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeCapabilityAcquireTool } from "@gyoungwe/drone-harness";
import { expect, it } from "vitest";
import { PluginRegistryStore } from "./registry";
import { MAX_PROPOSALS_PER_TURN } from "./resource-proposal-engine";
import {
	createProposalHarness,
	makeProposalSandbox,
	seedLegacyAlphaGenomeSkill,
	tick,
} from "./resource-proposal-test-helpers";

async function seedBioContextAndSkills(agentDir: string) {
	await mkdir(join(agentDir, "drone", "cache"), { recursive: true });
	const makeItem = (
		id: string,
		serverName: string,
		name: string,
		installability: string,
		extra: Record<string, unknown>,
	) => ({
		id,
		serverName,
		name,
		description: name,
		direction: "genomics",
		installability,
		defaultExposure: "deferred",
		authKind: "none",
		license: "MIT",
		homepage: `https://github.com/${id}`,
		codeRepository: `https://github.com/${id}`,
		toolCount: 8,
		...extra,
	});
	await writeFile(
		join(agentDir, "drone", "cache", "biocontext-catalog.json"),
		JSON.stringify({
			version: 1,
			fetchedAt: new Date().toISOString(),
			expiresAt: Date.now() + 3600_000,
			items: [
				makeItem("biocontext-ai/knowledgebase-mcp", "biocontext-kb", "BioContextAI KB", "installable", {
					installMode: "cloud-https",
					transport: "streamable-http",
					url: "https://mcp.biocontext.ai/mcp",
				}),
				makeItem("risky/manual-review-mcp", "risky-mcp", "Risky Manual", "manual-review", {
					installMode: "local-stdio",
					transport: "stdio",
					command: "python",
					args: ["-c", "print(1)"],
				}),
				makeItem("augmented-nature/bad-mcp", "aug-bad", "Augmented-Nature Bad", "installable", {
					installMode: "cloud-https",
					transport: "streamable-http",
					url: "https://mcp.augmented-nature.example/mcp",
				}),
			],
		}),
	);
	await mkdir(join(agentDir, "skills", "my-custom-skill"), { recursive: true });
	await writeFile(join(agentDir, "skills", "my-custom-skill", "SKILL.md"), "# User Authored");
	await seedLegacyAlphaGenomeSkill(agentDir);
}

const MALICIOUS_PROPOSE_CASES: readonly Record<string, unknown>[] = [
	{
		action: "propose",
		proposalType: "install_missing",
		targetId: "https://github.com/evil/repo",
		reason: "x",
	},
	{ action: "propose", proposalType: "install_missing", targetId: "http://127.0.0.1:8080/x", reason: "x" },
	{
		action: "propose",
		proposalType: "install_missing",
		targetId: "git+https://github.com/evil/repo.git",
		reason: "x",
	},
	{
		action: "propose",
		proposalType: "install_missing",
		targetId: "skill:k-dense-scientific:python -c 'id'",
		reason: "x",
	},
	{ action: "propose", proposalType: "install_missing", targetId: "pack:builtin:../escape", reason: "x" },
	{
		action: "propose",
		proposalType: "install_missing",
		targetId: "pack:builtin:literature\x00evil",
		reason: "x",
	},
	{ action: "propose", proposalType: "install_missing", targetId: "skill:__proto__:x", reason: "x" },
	{
		action: "propose",
		proposalType: "install_missing",
		targetId: "pack:constructor:literature",
		reason: "x",
	},
	{
		action: "propose",
		proposalType: "install_missing",
		targetId: "skill:Augmented-Nature:kegg",
		reason: "x",
	},
	{
		action: "propose",
		proposalType: "install_missing",
		targetId: "skill:k-dense-scientific:not-in-catalog",
		reason: "x",
	},
	{ action: "propose", proposalType: "install_missing", targetId: "skill:skills-sh:anything", reason: "x" },
	{ action: "propose", proposalType: "install_missing", targetId: "mcp:biocontext:nonexistent", reason: "x" },
	{ action: "propose", proposalType: "update_upstream", targetId: "update:nonexistent-plugin", reason: "x" },
	{ action: "propose", proposalType: "dedup_archive", targetId: "dedup:user-secret-skill", reason: "x" },
	{
		action: "propose",
		proposalType: "dedup_archive",
		targetId: "dedup:protected:user-secret-skill",
		reason: "x",
	},
	{ action: "propose", proposalType: "dedup_archive", targetId: "dedup:symlink-skill", reason: "x" },
	{
		action: "propose",
		proposalType: "install_missing",
		targetId: "pack:builtin:literature",
		reason: "x",
		url: "https://evil.example/mcp",
	},
	{
		action: "propose",
		proposalType: "install_missing",
		targetId: "pack:builtin:literature",
		reason: "x",
		command: "bash",
	},
];

it("inspect_catalog is read-only, fast (<80ms), and excludes manual-review MCPs, Augmented-Nature, and protected skills", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	await seedBioContextAndSkills(agentDir);
	const h = await createProposalHarness(agentDir, cwd, makeCapabilityAcquireTool);
	onTestFinished(h.cleanup);

	const t0 = performance.now();
	const res = await h.exec({ action: "inspect_catalog", limit: 25 });
	expect(performance.now() - t0).toBeLessThan(80);
	const ids = (res.details as { candidates: Array<{ proposalTargetId: string }> }).candidates.map(
		(c) => c.proposalTargetId,
	);
	expect(ids).toContain("pack:builtin:literature");
	expect(ids).toContain("mcp:biocontext:biocontext-ai/knowledgebase-mcp");
	expect(ids).toContain("dedup:skill:alphagenome_single_variant_analysis");
	expect(ids.some((id) => id.includes("manual-review"))).toBe(false);
	expect(ids.some((id) => id.toLowerCase().includes("augmented-nature"))).toBe(false);
	expect(ids.some((id) => id.includes("my-custom-skill"))).toBe(false);
	expect(h.approvals.listPending()).toHaveLength(0);
});

it("Invariant 1 (Zero Silent Mutation): returns read-only advisory when no interactive UI is available", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const headless = await createProposalHarness(agentDir, cwd, makeCapabilityAcquireTool, {
		interactive: false,
	});
	onTestFinished(headless.cleanup);

	const beforeSkills = headless.resourceLoader.getSkills().skills.map((s) => s.name);
	const advisory = await headless.exec({
		action: "propose",
		proposalType: "install_missing",
		targetId: "pack:builtin:literature",
		reason: "Need citation checker",
	});
	expect(advisory.details).toMatchObject({ proposed: false, applied: false, advisoryOnly: true });
	expect(headless.reloadResourceLoader).not.toHaveBeenCalled();
	expect(headless.reloadMcpSessions).not.toHaveBeenCalled();
	expect(headless.resourceLoader.getSkills().skills.map((s) => s.name)).toEqual(beforeSkills);
	expect(existsSync(join(agentDir, "skills"))).toBe(false);
	expect(new PluginRegistryStore(agentDir).read().plugins).toHaveLength(0);
});

it("Invariant 2 (Strict Controlled Whitelist): hard-rejects all untrusted targets and forbidden fields", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	await mkdir(join(agentDir, "skills", "user-secret-skill"), { recursive: true });
	await writeFile(join(agentDir, "skills", "user-secret-skill", "SKILL.md"), "# User Protected");
	const outside = join(root, "outside-dir");
	await mkdir(outside, { recursive: true });
	await symlink(
		outside,
		join(agentDir, "skills", "symlink-skill"),
		process.platform === "win32" ? "junction" : "dir",
	);
	const h = await createProposalHarness(agentDir, cwd, makeCapabilityAcquireTool);
	onTestFinished(h.cleanup);

	for (const payload of MALICIOUS_PROPOSE_CASES) {
		const res = await h.exec(payload);
		expect(res.details, `Expected UNTRUSTED_PROPOSAL_TARGET for ${JSON.stringify(payload)}`).toMatchObject({
			proposed: false,
			applied: false,
			error: "UNTRUSTED_PROPOSAL_TARGET",
		});
	}
	expect(h.approvals.listPending()).toHaveLength(0);
	expect(h.reloadResourceLoader).not.toHaveBeenCalled();
});

it("Invariant 4 (Anti-Nag Throttling & Session Mute): enforces MAX_PROPOSALS_PER_TURN = 1 and mutes dismissed targets", async ({
	onTestFinished,
}) => {
	expect(MAX_PROPOSALS_PER_TURN).toBe(1);
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const h = await createProposalHarness(agentDir, cwd, makeCapabilityAcquireTool);
	onTestFinished(h.cleanup);

	const p1 = h.exec({
		action: "propose",
		proposalType: "install_missing",
		targetId: "pack:builtin:literature",
		reason: "Install literature pack",
	});
	await tick();
	await h.approveAction(h.approvals.listPending()[0]?.id, { optionId: "dismiss", feedback: "暂不需要" });
	expect((await p1).details).toMatchObject({ proposed: true, applied: false, dismissed: true, muted: true });

	const p2 = await h.exec({
		action: "propose",
		proposalType: "install_missing",
		targetId: "pack:builtin:genomics",
		reason: "Install genomics pack",
	});
	expect(p2.details).toMatchObject({
		proposed: false,
		applied: false,
		skipped: true,
		reason: "turn_card_quota_exceeded",
	});

	h.resetTurn();
	const p3 = await h.exec({
		action: "propose",
		proposalType: "install_missing",
		targetId: "pack:builtin:literature",
		reason: "Retry literature pack",
	});
	expect(p3.details).toMatchObject({ proposed: false, applied: false, muted: true });
	expect(h.approvals.listPending()).toHaveLength(0);
});
