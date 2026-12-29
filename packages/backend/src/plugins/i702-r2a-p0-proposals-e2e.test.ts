import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PermissionRequest as SharedPermissionRequest } from "@drone/shared";
import { makeCapabilityAcquireTool } from "@gyoungwe/drone-harness";
import { expect, it } from "vitest";
import { mapPermissionRequest } from "../nsh-host/events-bridge-dispatch";
import type { NshHostContext } from "../nsh-host/types";
import { PluginInstallTransactionManager } from "./install-transaction";
import { PluginRegistryStore } from "./registry";
import { applyApprovedResourceProposal } from "./resource-proposal-apply";
import { resolveTrustedProposalTarget } from "./resource-proposal-engine";
import {
	createProposalHarness,
	makeProposalSandbox,
	seedLegacyAlphaGenomeSkill,
	tick,
} from "./resource-proposal-test-helpers";
import { resolveScienceCacheDir } from "./science-fetch";
import { makeUpstreamKey, resolveUpstreamCachePath } from "./upstream-tracker";

const makeNshCtx = (agentDir: string, cwd: string): NshHostContext => ({
	backend: { projectTrust: { read: () => ({ trusted: true }) } as never },
	agentDir,
	defaultCwd: cwd,
	workspaceRoots: new Set([cwd]),
	emitEvent: () => undefined,
});

it("P0-1 E2E (install_missing & enable_existing): maps real events to low risk with working approval", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const h = await createProposalHarness(agentDir, cwd, makeCapabilityAcquireTool, { projectTrusted: true });
	onTestFinished(h.cleanup);

	const pInstall = h.exec({
		action: "propose",
		proposalType: "install_missing",
		targetId: "pack:builtin:literature",
		reason: "Need literature tools",
	});
	await tick();
	const raw1 = h.approvals.listPending()[0] as SharedPermissionRequest;
	const mapped1 = mapPermissionRequest(raw1);
	expect(mapped1).toMatchObject({
		scenario: "resource_proposal",
		action: "other",
		sessionOnly: true,
		risk: "low",
	});
	expect(mapped1.options?.map((o) => o.effect)).toEqual([
		"resource_install_global",
		"resource_install_project",
		"resource_dismiss_session",
	]);
	await h.approveAction(raw1.id, { optionId: "install_global" });
	const installRes = (await pInstall).details as { applied: boolean; receipt?: { installId?: string } };
	expect(installRes.applied).toBe(true);
	const installId = installRes.receipt?.installId ?? "";

	await new PluginInstallTransactionManager(agentDir).toggle({ installId, enabled: false, cwd });
	h.resetTurn();
	const pEnable = h.exec({
		action: "propose",
		proposalType: "enable_existing",
		targetId: "pack:builtin:literature",
		reason: "Re-enable pack",
	});
	await tick();
	const raw2 = h.approvals.listPending()[0] as SharedPermissionRequest;
	expect(mapPermissionRequest(raw2).risk).toBe("low");
	await h.approveAction(raw2.id, { optionId: "enable_project" });
	expect((await pEnable).details).toMatchObject({ applied: true, scope: "project" });
});

it("P0-1 E2E (update_upstream & dedup_archive): maps to medium/low risk and applies cleanly", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const h = await createProposalHarness(agentDir, cwd, makeCapabilityAcquireTool, { projectTrusted: true });
	onTestFinished(h.cleanup);
	const pInstall = h.exec({
		action: "propose",
		proposalType: "install_missing",
		targetId: "pack:builtin:literature",
		reason: "Install first",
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
					commitMessage: "feat: update",
				},
			},
		}),
	);
	h.resetTurn();
	const pUpdate = h.exec({
		action: "propose",
		proposalType: "update_upstream",
		targetId: `update:${installId}`,
		reason: "Upgrade commit",
	});
	await tick();
	const rawUpd = h.approvals.listPending()[0] as SharedPermissionRequest;
	expect(mapPermissionRequest(rawUpd).risk).toBe("medium");
	await h.approveAction(rawUpd.id, { optionId: "dismiss" });
	await pUpdate;

	await seedLegacyAlphaGenomeSkill(agentDir);
	h.resetTurn();
	const pDedup = h.exec({
		action: "propose",
		proposalType: "dedup_archive",
		targetId: "dedup:skill:alphagenome_single_variant_analysis",
		reason: "Archive legacy skill",
	});
	await tick();
	const rawDedup = h.approvals.listPending()[0] as SharedPermissionRequest;
	expect(mapPermissionRequest(rawDedup).risk).toBe("low");
	await h.approveAction(rawDedup.id, { optionId: "dedup_archive" });
	expect((await pDedup).details).toMatchObject({ proposed: true, applied: true });
});

it("P0-1 E2E (local_ag): maps local Antigravity sync proposal to low risk and installs atomically", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const agDir = join(root, "ag-plugins");
	await mkdir(join(agDir, "scientific-literature", "skills", "citation_checker"), { recursive: true });
	await writeFile(
		join(agDir, "scientific-literature", "plugin.json"),
		JSON.stringify({ name: "scientific-literature", displayName: "Scientific Literature", version: "1.1.0" }),
	);
	await writeFile(join(agDir, "scientific-literature", "LICENSE"), "Apache License\nVersion 2.0");
	await writeFile(
		join(agDir, "scientific-literature", "skills", "citation_checker", "SKILL.md"),
		"---\nname: citation-checker\ndescription: Audit\n---\n",
	);
	const resolvedAg = resolveTrustedProposalTarget(
		agentDir,
		cwd,
		"install_missing",
		"local_ag:scientific-literature",
		{ projectTrusted: true, localAgPluginsDir: agDir },
	);
	expect(resolvedAg.ok).toBe(true);
	if (!resolvedAg.ok) return;
	expect(
		mapPermissionRequest({
			id: "req-ag",
			sessionId: "s1",
			title: "local_ag",
			message: "sync",
			kind: "other",
			explicit: true,
			sessionOnly: true,
			scenario: "resource_proposal",
			resourceProposalContext: resolvedAg.target.context,
		}).risk,
	).toBe("low");
	const appliedAg = await applyApprovedResourceProposal(resolvedAg.target, "resource_install_global", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(agentDir, cwd),
		localAgPluginsDir: agDir,
	});
	expect(appliedAg).toMatchObject({ applied: true, targetId: "local_ag:scientific-literature" });
});

it("P0-1 fail-closed: keeps untrusted/malformed resource_proposal strictly at risk: high", () => {
	const forged: SharedPermissionRequest[] = [
		{
			id: "b1",
			sessionId: "s1",
			title: "missing",
			message: "",
			kind: "other",
			sessionOnly: true,
			scenario: "resource_proposal",
		},
		{
			id: "b2",
			sessionId: "s1",
			title: "url",
			message: "",
			kind: "other",
			sessionOnly: true,
			scenario: "resource_proposal",
			resourceProposalContext: { proposalType: "install_missing", targetId: "https://evil.example/repo" },
		},
		{
			id: "b3",
			sessionId: "s1",
			title: "protected",
			message: "",
			kind: "other",
			sessionOnly: true,
			scenario: "resource_proposal",
			resourceProposalContext: { proposalType: "dedup_archive", targetId: "dedup:protected:ppt-master" },
		},
		{
			id: "b4",
			sessionId: "s1",
			title: "escalate",
			message: "",
			kind: "other",
			sessionOnly: true,
			scenario: "resource_proposal",
			resourceProposalContext: { proposalType: "install_missing", targetId: "pack:builtin:literature" },
			options: [{ id: "bad", effect: "allow_project_rule", label: "Escalate" }],
		},
		{
			id: "b5",
			sessionId: "s1",
			title: "cmd",
			message: "",
			kind: "command",
			sessionOnly: true,
			scenario: "resource_proposal",
			resourceProposalContext: { proposalType: "install_missing", targetId: "pack:builtin:literature" },
		},
	];
	for (const req of forged) expect(mapPermissionRequest(req).risk, req.id).toBe("high");
});

it("P0-1 adversarial: fails closed on prototype keys, missing/unsafe badge, null/escalated options, and bad segments", () => {
	const base = {
		sessionId: "s1",
		title: "x",
		message: "",
		kind: "other" as const,
		sessionOnly: true,
		scenario: "resource_proposal" as const,
	};
	const okCtx = {
		proposalType: "install_missing" as const,
		targetId: "pack:builtin:literature",
		securityBadge: "内置科研包 · 安全校验通过",
	};
	const forged: SharedPermissionRequest[] = [
		{
			...base,
			id: "b6-proto",
			resourceProposalContext: {
				proposalType: "toString" as never,
				targetId: "pack:builtin:literature",
				securityBadge: "ok",
			},
		},
		{
			...base,
			id: "b7-no-badge",
			resourceProposalContext: { proposalType: "install_missing", targetId: "pack:builtin:literature" },
		},
		{
			...base,
			id: "b8-unsafe-badge",
			resourceProposalContext: { ...okCtx, securityBadge: "未通过安全校验" },
		},
		{ ...base, id: "b9-null-opt", resourceProposalContext: okCtx, options: [null as never] },
		{
			...base,
			id: "b10-esc-id",
			resourceProposalContext: okCtx,
			options: [{ id: "allow_always", effect: "resource_install_global", label: "Always" }],
		},
		{ ...base, id: "b11-bad-seg", resourceProposalContext: { ...okCtx, targetId: "pack:builtin:-evil" } },
		{ ...base, id: "b12-array-ctx", resourceProposalContext: [] as never },
	];
	for (const req of forged) expect(mapPermissionRequest(req).risk, req.id).toBe("high");
});

it("P0-8 adversarial: honors mid-flight AbortSignal before disk commit", async ({ onTestFinished }) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const pack = resolveTrustedProposalTarget(agentDir, cwd, "install_missing", "pack:builtin:literature");
	expect(pack.ok).toBe(true);
	if (!pack.ok) return;
	await rm(resolveScienceCacheDir(agentDir), { recursive: true, force: true });
	const midAbort = new AbortController();
	const midRes = await applyApprovedResourceProposal(pack.target, "resource_install_global", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(agentDir, cwd),
		signal: midAbort.signal,
		sciencePackFetcher: async (id) => {
			midAbort.abort();
			return {
				sourceRepo: "google-deepmind/science-skills",
				sourceUrl: "https://github.com/google-deepmind/science-skills",
				ref: "main",
				subdirPath: `skills/${id}`,
				commitSha: "a".repeat(40),
				files: [
					{
						relativePath: "SKILL.md",
						content: Buffer.from("# ok"),
						sizeBytes: 4,
						sha256: "0".repeat(64),
						isText: true,
					},
				],
				skippedUnsupported: [],
			};
		},
	});
	expect(midRes).toMatchObject({ applied: false, error: "CANCELLED", cancelled: true });
	expect(new PluginRegistryStore(agentDir).read().plugins).toHaveLength(0);
});
