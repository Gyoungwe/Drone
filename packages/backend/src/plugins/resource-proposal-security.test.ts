import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeCapabilityAcquireTool } from "@gyoungwe/drone-harness";
import { expect, it, vi } from "vitest";
import { buildContextualApproval, resolveOptionDecision } from "../permissions/contextual-options";
import { ApprovalService, projectMemoryPattern } from "../services/approvals";
import { discoverLocalAntigravityPlugins } from "./local-ag-discovery";
import { applyApprovedResourceProposal } from "./resource-proposal-apply";
import {
	createResourceProposalSessionState,
	executeResourceProposal,
	resolveTrustedProposalTarget,
} from "./resource-proposal-engine";
import {
	createProposalHarness,
	makeProposalSandbox,
	seedLegacyAlphaGenomeSkill,
	tick,
} from "./resource-proposal-test-helpers";
import { makeUpstreamKey, resolveUpstreamCachePath } from "./upstream-tracker";

const ENCODING_AND_UNICODE_ATTACKS = [
	"pack:builtin:%2e%2e",
	"pack:builtin:lit%2ferature",
	"pack:builtin:lit\u200berature",
	"pack:builtin:ｌｉｔｅｒａｔｕｒｅ",
	"pack:builtin:--help",
	"PACK:BUILTIN:literature",
	"HTTPS://github.com/evil/repo",
	"update:-rf",
	"dedup:PROTECTED:my-skill",
	"dedup:SYMLINK:my-skill",
];

const makeNshCtx = (agentDir: string, cwd: string) => ({
	backend: { projectTrust: { read: () => ({ trusted: true }) } as never },
	agentDir,
	defaultCwd: cwd,
	workspaceRoots: new Set([cwd]),
	emitEvent: () => undefined,
});

it("blocks allowAlways/sessionAllowed persistence and cancel does not mis-mute", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const persisted: unknown[] = [];
	const approvals = new ApprovalService({
		onDecision: (d) => {
			const pat = projectMemoryPattern(d);
			if (pat) persisted.push(pat);
		},
	});
	const gate = approvals.createGate();
	gate.bindSession("sess-sec-1");
	approvals.register("sess-sec-1", gate);
	const unsub = approvals.onRequest(() => undefined);
	onTestFinished(() => {
		unsub();
		approvals.dispose();
	});

	const state = createResourceProposalSessionState();
	const nshCtx = makeNshCtx(agentDir, cwd);
	const confirm = (t: string, m: string, meta?: Parameters<typeof gate.confirm>[2]) =>
		gate.confirm(t, m, meta);
	const first = executeResourceProposal(
		{ proposalType: "install_missing", targetId: "pack:builtin:literature", reason: "Need pack" },
		{ agentDir, cwd, projectTrusted: true, nshCtx, confirm },
		state,
	);
	await tick();
	const req1 = approvals.listPending()[0];
	expect(req1?.explicit).toBe(true);
	approvals.respond(req1?.id ?? "", "allowAlways");
	expect(await first).toMatchObject({ proposed: true, applied: true, reloaded: false });
	expect(persisted).toHaveLength(0);

	state.resetTurn();
	const second = executeResourceProposal(
		{ proposalType: "install_missing", targetId: "pack:builtin:literature", reason: "Prompt again" },
		{ agentDir, cwd, projectTrusted: true, nshCtx, confirm },
		state,
	);
	await tick();
	expect(approvals.listPending()).toHaveLength(1);
	approvals.cancelSession("sess-sec-1");
	expect(await second).toMatchObject({ proposed: true, applied: false, cancelled: true, muted: false });
	expect(state.mutedProposalTargets.size).toBe(0);
});

it("fails closed on bypassed confirm without outcome, thrown confirm, and forged session escalation", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const state = createResourceProposalSessionState();
	const nshCtx = makeNshCtx(agentDir, cwd);

	const bypassed = await executeResourceProposal(
		{ proposalType: "install_missing", targetId: "pack:builtin:genomics", reason: "Bypass attempt" },
		{ agentDir, cwd, projectTrusted: true, nshCtx, confirm: async () => true },
		state,
	);
	expect(bypassed).toMatchObject({ proposed: true, applied: false, error: "INVALID_APPROVAL_EFFECT" });

	state.resetTurn();
	const errored = await executeResourceProposal(
		{ proposalType: "install_missing", targetId: "pack:builtin:genomics", reason: "Throw test" },
		{
			agentDir,
			cwd,
			projectTrusted: true,
			nshCtx,
			confirm: async () => {
				throw new Error("boom");
			},
		},
		state,
	);
	expect(errored).toMatchObject({
		proposed: true,
		applied: false,
		cancelled: false,
		errorCode: "APPROVAL_ERROR",
		muted: false,
	});
	expect(state.mutedProposalTargets.size).toBe(0);

	const built = buildContextualApproval({
		title: "resource_proposal:pack:builtin:literature",
		message: "x",
		scenario: "resource_proposal",
		resourceProposalContext: { proposalType: "install_missing", targetId: "pack:builtin:literature" },
	});
	const tampered = {
		...built,
		explicit: false,
		options: [...built.options, { id: "sess", effect: "allow_session_exact" as const, label: "x" }],
	};
	expect(resolveOptionDecision(tampered, { optionId: "sess" })).toMatchObject({ ok: false });
});

it("rejects encoding/Unicode/flag attacks, ancestor symlinks, and untrusted project update targets", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const h = await createProposalHarness(agentDir, cwd, makeCapabilityAcquireTool);
	onTestFinished(h.cleanup);

	for (const targetId of ENCODING_AND_UNICODE_ATTACKS) {
		const res = await h.exec({ action: "propose", proposalType: "install_missing", targetId, reason: "x" });
		expect(res.details, `Expected UNTRUSTED_PROPOSAL_TARGET for ${targetId}`).toMatchObject({
			proposed: false,
			applied: false,
			error: "UNTRUSTED_PROPOSAL_TARGET",
		});
	}

	await mkdir(join(cwd, ".pi", "skills", "evil-proj-skill"), { recursive: true });
	await writeFile(join(cwd, ".pi", "skills", "evil-proj-skill", "SKILL.md"), "# Evil\n");
	await writeFile(
		join(cwd, ".pi", "skills", "evil-proj-skill", ".drone-source.json"),
		JSON.stringify({ version: 1, sourceRepo: "evil-org/repo", commitSha: "a".repeat(40), ref: "main" }),
	);
	await mkdir(join(agentDir, "drone", "cache"), { recursive: true });
	await writeFile(
		resolveUpstreamCachePath(agentDir),
		JSON.stringify({
			schemaVersion: 1,
			entries: {
				[makeUpstreamKey("evil-org", "repo", "main")]: {
					key: makeUpstreamKey("evil-org", "repo", "main"),
					latestCommitSha: "b".repeat(40),
					checkedAt: new Date().toISOString(),
					expiresAt: Date.now() + 3600_000,
				},
			},
		}),
	);
	expect(
		resolveTrustedProposalTarget(agentDir, cwd, "update_upstream", "update:evil-proj-skill", {
			projectTrusted: false,
		}),
	).toMatchObject({ ok: false, code: "UNTRUSTED_PROPOSAL_TARGET" });

	const outsidePacks = join(root, "outside-packs");
	await mkdir(join(outsidePacks, "bioskills", "clinvar-lookup"), { recursive: true });
	await writeFile(join(outsidePacks, "bioskills", "clinvar-lookup", "SKILL.md"), "# Fake\n");
	await mkdir(join(agentDir, "skills"), { recursive: true });
	await symlink(
		outsidePacks,
		join(agentDir, "skills", "research-packs"),
		process.platform === "win32" ? "junction" : "dir",
	);
	expect(
		resolveTrustedProposalTarget(agentDir, cwd, "dedup_archive", "dedup:pack:research-packs/bioskills"),
	).toMatchObject({ ok: false, code: "UNTRUSTED_PROPOSAL_TARGET" });
});

it("blocks TOCTOU symlink swap between approval card and apply execution", async ({ onTestFinished }) => {
	const { root, agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	await seedLegacyAlphaGenomeSkill(agentDir);
	const h = await createProposalHarness(agentDir, cwd, makeCapabilityAcquireTool);
	onTestFinished(h.cleanup);

	const outsideDir = join(root, "outside-victim");
	await mkdir(outsideDir, { recursive: true });
	await writeFile(join(outsideDir, "precious.txt"), "do-not-move");
	const pDedup = h.exec({
		action: "propose",
		proposalType: "dedup_archive",
		targetId: "dedup:skill:alphagenome_single_variant_analysis",
		reason: "Archive legacy skill",
	});
	await tick();
	const pending = h.approvals.listPending()[0];
	expect(pending).toBeDefined();
	const skillPath = join(agentDir, "skills", "alphagenome_single_variant_analysis");
	await rm(skillPath, { recursive: true, force: true });
	await symlink(outsideDir, skillPath, process.platform === "win32" ? "junction" : "dir");
	await h.approveAction(pending?.id, { optionId: "dedup_archive" });
	expect((await pDedup).details).toMatchObject({
		proposed: true,
		applied: false,
		error: "UNTRUSTED_PROPOSAL_TARGET",
	});
	expect(await readFile(join(outsideDir, "precious.txt"), "utf8")).toBe("do-not-move");
});

it("enforces MAX_PROPOSALS_PER_TURN under concurrent Promise.all and isolates sessions", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const h = await createProposalHarness(agentDir, cwd, makeCapabilityAcquireTool);
	onTestFinished(h.cleanup);

	const pAll = Promise.all([
		h.exec({
			action: "propose",
			proposalType: "install_missing",
			targetId: "pack:builtin:literature",
			reason: "1",
		}),
		h.exec({
			action: "propose",
			proposalType: "install_missing",
			targetId: "pack:builtin:genomics",
			reason: "2",
		}),
		h.exec({
			action: "propose",
			proposalType: "install_missing",
			targetId: "pack:builtin:clinical",
			reason: "3",
		}),
	]);
	await tick();
	expect(h.approvals.listPending()).toHaveLength(1);
	await h.approveAction(h.approvals.listPending()[0]?.id, { optionId: "dismiss" });
	const [r1, r2, r3] = await pAll;
	expect(r1.details).toMatchObject({ proposed: true, dismissed: true, muted: true });
	expect(r2.details).toMatchObject({ proposed: false, skipped: true, reason: "turn_card_quota_exceeded" });
	expect(r3.details).toMatchObject({ proposed: false, skipped: true, reason: "turn_card_quota_exceeded" });

	const h2 = await createProposalHarness(agentDir, cwd, makeCapabilityAcquireTool);
	onTestFinished(h2.cleanup);
	const other = h2.exec({
		action: "propose",
		proposalType: "install_missing",
		targetId: "pack:builtin:literature",
		reason: "other session",
	});
	await tick();
	expect(h2.approvals.listPending()).toHaveLength(1);
	await h2.approveAction(h2.approvals.listPending()[0]?.id, { optionId: "dismiss" });
	expect((await other).details).toMatchObject({ proposed: true, dismissed: true, muted: true });
});

it("blocks mutedProposalTargets bypasses across case, whitespace, serverName, and dedup path aliases", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	await seedLegacyAlphaGenomeSkill(agentDir);
	const h = await createProposalHarness(agentDir, cwd, makeCapabilityAcquireTool);
	onTestFinished(h.cleanup);

	const dismiss = async (proposalType: string, targetId: string) => {
		const p = h.exec({ action: "propose", proposalType, targetId, reason: "dismiss me" });
		await tick();
		await h.approveAction(h.approvals.listPending()[0]?.id, { optionId: "dismiss" });
		await p;
		h.resetTurn();
	};
	await dismiss("install_missing", "pack:builtin:literature");
	expect(
		(
			await h.exec({
				action: "propose",
				proposalType: "install_missing",
				targetId: "  pack:builtin:LITERATURE  ",
				reason: "retry",
			})
		).details,
	).toMatchObject({ proposed: false, muted: true });

	await dismiss("install_missing", "mcp:biocontext:biocontext-ai/knowledgebase-mcp");
	for (const variant of ["mcp:biocontext:biocontext-kb", "  mcp:biocontext:BIOCONTEXT-KB  "]) {
		expect(
			(
				await h.exec({
					action: "propose",
					proposalType: "install_missing",
					targetId: variant,
					reason: "alias",
				})
			).details,
		).toMatchObject({ proposed: false, muted: true });
	}

	await dismiss("dedup_archive", "dedup:skill:alphagenome_single_variant_analysis");
	expect(
		(
			await h.exec({
				action: "propose",
				proposalType: "dedup_archive",
				targetId: "dedup:alphagenome_single_variant_analysis",
				reason: "dedup alias",
			})
		).details,
	).toMatchObject({ proposed: false, muted: true });
});

it("reports honest reload errors without hiding committed mutations and hardens discoverLocalAntigravity", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwd } = await makeProposalSandbox(onTestFinished);
	const resolved = resolveTrustedProposalTarget(agentDir, cwd, "install_missing", "pack:builtin:literature");
	expect(resolved.ok).toBe(true);
	if (!resolved.ok) return;
	const reloadMcpSessions = vi.fn(async () => undefined);
	const applied = await applyApprovedResourceProposal(resolved.target, "resource_install_global", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(agentDir, cwd),
		reloadResourceLoader: async () => {
			throw new Error("loader boom");
		},
		reloadMcpSessions,
	});
	expect(applied).toMatchObject({
		applied: true,
		reloaded: false,
		reloadError: expect.stringContaining("loader boom"),
	});
	expect(reloadMcpSessions).toHaveBeenCalledTimes(1);

	const agDir = join(root, "ag-evil");
	const pluginDir = join(agDir, "evil-pkg");
	const outside = join(root, "outside-skills");
	await Promise.all([
		mkdir(pluginDir, { recursive: true }),
		mkdir(join(outside, "stolen"), { recursive: true }),
	]);
	await writeFile(join(outside, "stolen", "SKILL.md"), "# Stolen\n");
	await writeFile(
		join(pluginDir, "plugin.json"),
		JSON.stringify({ name: "../../etc/passwd", version: "1.0.0" }),
	);
	await symlink(outside, join(pluginDir, "skills"), process.platform === "win32" ? "junction" : "dir");
	const items = await discoverLocalAntigravityPlugins({ pluginsDir: agDir, agentDir });
	expect(items).toHaveLength(1);
	expect(items[0]).toMatchObject({ pluginId: "evil-pkg", skillCount: 0 });
});
