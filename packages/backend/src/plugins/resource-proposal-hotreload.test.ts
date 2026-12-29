import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeCapabilityAcquireTool } from "@gyoungwe/drone-harness";
import { expect, it } from "vitest";
import { PluginInstallTransactionManager } from "./install-transaction";
import {
	createProposalHarness,
	makeProposalSandbox,
	seedLegacyAlphaGenomeSkill,
	tick,
} from "./resource-proposal-test-helpers";
import { makeUpstreamKey, resolveUpstreamCachePath } from "./upstream-tracker";

it("Invariant 3a (Pi-Native Same-Turn Hot-Reload): install pack + install BioContext MCP reload live loader and MCP sessions", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const h = await createProposalHarness(agentDir, cwd, makeCapabilityAcquireTool);
	onTestFinished(h.cleanup);

	const installP = h.exec({
		action: "propose",
		proposalType: "install_missing",
		targetId: "pack:builtin:literature",
		reason: "Need citation verification skills",
	});
	await tick();
	const req1 = h.approvals.listPending()[0];
	expect(req1?.scenario).toBe("resource_proposal");
	expect(req1?.options?.map((o) => o.effect)).toEqual([
		"resource_install_global",
		"resource_install_project",
		"resource_dismiss_session",
	]);
	await h.approveAction(req1?.id, { optionId: "install_global" });
	expect((await installP).details).toMatchObject({
		proposed: true,
		applied: true,
		reloaded: true,
		scope: "global",
		readySkills: expect.arrayContaining(["literature-search-openalex"]),
	});
	expect(h.resourceLoader.getSkills().skills.some((s) => s.name === "literature-search-openalex")).toBe(true);

	h.resetTurn();
	const mcpP = h.exec({
		action: "propose",
		proposalType: "install_missing",
		targetId: "mcp:biocontext:biocontext-ai/knowledgebase-mcp",
		reason: "Need STRING/Reactome KG lookup",
	});
	await tick();
	await h.approveAction(h.approvals.listPending()[0]?.id, { optionId: "install_global" });
	expect((await mcpP).details).toMatchObject({ proposed: true, applied: true, reloaded: true });
	const mcpJson = JSON.parse(await readFile(join(agentDir, "mcp.json"), "utf8")) as {
		mcpServers: Record<string, { url?: string; exposure?: string }>;
	};
	expect(mcpJson.mcpServers["biocontext-kb"]).toMatchObject({
		url: "https://mcp.biocontext.ai/mcp",
		exposure: "deferred",
	});
});

it("Invariant 3b (Pi-Native Same-Turn Hot-Reload): update detection and dedup archive update live DefaultResourceLoader", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const h = await createProposalHarness(agentDir, cwd, makeCapabilityAcquireTool);
	onTestFinished(h.cleanup);
	const pInstall = h.exec({
		action: "propose",
		proposalType: "install_missing",
		targetId: "pack:builtin:literature",
		reason: "Install literature pack",
	});
	await tick();
	await h.approveAction(h.approvals.listPending()[0]?.id, { optionId: "install_global" });
	const installId =
		((await pInstall).details as { receipt?: { installId?: string } }).receipt?.installId ?? "";
	await mkdir(join(agentDir, "drone", "cache"), { recursive: true });
	await writeFile(
		resolveUpstreamCachePath(agentDir),
		JSON.stringify({
			schemaVersion: 1,
			entries: {
				[makeUpstreamKey("google-deepmind", "science-skills", "main")]: {
					key: makeUpstreamKey("google-deepmind", "science-skills", "main"),
					latestCommitSha: "b".repeat(40),
					checkedAt: new Date().toISOString(),
					expiresAt: Date.now() + 3600_000,
					commitMessage: "feat: upgrade gtex_v10",
				},
			},
		}),
	);
	const inspected = (await h.exec({ action: "inspect_catalog", kinds: ["update"] })).details as {
		candidates: Array<{ proposalTargetId: string }>;
	};
	expect(inspected.candidates.map((c) => c.proposalTargetId)).toContain(`update:${installId}`);

	await seedLegacyAlphaGenomeSkill(agentDir);
	await h.resourceLoader.reload();
	expect(
		h.resourceLoader.getSkills().skills.some((s) => s.name === "alphagenome-single-variant-analysis"),
	).toBe(true);
	h.resetTurn();
	const dedupP = h.exec({
		action: "propose",
		proposalType: "dedup_archive",
		targetId: "dedup:skill:alphagenome_single_variant_analysis",
		reason: "Superseded by alphagenome_model",
	});
	await tick();
	await h.approveAction(h.approvals.listPending()[0]?.id, { optionId: "dedup_archive" });
	expect((await dedupP).details).toMatchObject({ proposed: true, applied: true, reloaded: true });
	expect(
		h.resourceLoader.getSkills().skills.some((s) => s.name === "alphagenome-single-variant-analysis"),
	).toBe(false);
});

it("handles enable_existing for disabled packs and MCPs and fails closed on untrusted project scope", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const h = await createProposalHarness(agentDir, cwd, makeCapabilityAcquireTool, { projectTrusted: true });
	onTestFinished(h.cleanup);

	const pInstall = h.exec({
		action: "propose",
		proposalType: "install_missing",
		targetId: "pack:builtin:literature",
		reason: "Install literature pack",
	});
	await tick();
	await h.approveAction(h.approvals.listPending()[0]?.id, { optionId: "install_global" });
	const installId =
		((await pInstall).details as { receipt?: { installId?: string } }).receipt?.installId ?? "";
	await new PluginInstallTransactionManager(agentDir).toggle({ installId, enabled: false, cwd });

	h.resetTurn();
	const pEnable = h.exec({
		action: "propose",
		proposalType: "enable_existing",
		targetId: "pack:builtin:literature",
		reason: "Re-enable literature pack",
	});
	await tick();
	await h.approveAction(h.approvals.listPending()[0]?.id, { optionId: "enable_project" });
	expect((await pEnable).details).toMatchObject({
		proposed: true,
		applied: true,
		reloaded: true,
		scope: "project",
	});

	await writeFile(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: { "biocontext-kb": { url: "https://mcp.biocontext.ai/mcp", enabled: false } },
		}),
	);
	h.resetTurn();
	const pEnableMcp = h.exec({
		action: "propose",
		proposalType: "enable_existing",
		targetId: "mcp:biocontext:biocontext-ai/knowledgebase-mcp",
		reason: "Enable biocontext-kb MCP",
	});
	await tick();
	await h.approveAction(h.approvals.listPending()[0]?.id, { optionId: "enable_global" });
	expect((await pEnableMcp).details).toMatchObject({ proposed: true, applied: true, reloaded: true });

	const untrusted = await createProposalHarness(agentDir, cwd, makeCapabilityAcquireTool, {
		projectTrusted: false,
	});
	onTestFinished(untrusted.cleanup);
	const pUntrusted = untrusted.exec({
		action: "propose",
		proposalType: "install_missing",
		targetId: "mcp:biocontext:opentargets/platform-mcp",
		reason: "Project install in untrusted project",
	});
	await tick();
	await untrusted.approveAction(untrusted.approvals.listPending()[0]?.id, { optionId: "install_project" });
	await expect(pUntrusted).rejects.toThrow(/not trusted/iu);
});
