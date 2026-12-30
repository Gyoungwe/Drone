import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResourceProposalReceiptEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import { expect, it, vi } from "vitest";
import { subscribeResourceProposalReceipt } from "../extensions/host-ui-event-bridges";
import { skillSettings } from "../nsh-host/handlers/skills";
import type { NshHostContext } from "../nsh-host/types";
import { buildResourceProposalOptions } from "../permissions/contextual-decision";
import { ApprovalService } from "../services/approvals";
import { buildBuiltinPackManifest } from "./command-index";
import { computePreviewDigest, PluginInstallTransactionManager } from "./install-transaction";
import { archiveRedundant } from "./redundancy-archive";
import { auditRedundancy } from "./redundancy-auditor";
import { applyApprovedResourceProposal } from "./resource-proposal-apply";
import { executeVerifiedMutation } from "./resource-proposal-apply-mutations";
import {
	createResourceProposalSessionState,
	executeResourceProposal,
	resolveTrustedProposalTarget,
} from "./resource-proposal-engine";
import { loadBundledScienceSkills } from "./science-bundled-source";
import { getSciencePack } from "./science-packs";
import { validateSourceTreeEntries } from "./source-tree";
import { makeUpstreamKey, resolveUpstreamCachePath } from "./upstream-tracker";

async function makeSandbox(onTestFinished: (fn: () => Promise<void> | void) => void, prefix: string) {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const agentDir = join(root, "agent");
	const cwd = join(root, "proj");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	return { root, agentDir, cwd };
}

function makeNshCtx(
	agentDir: string,
	cwd: string,
	sessions?: NshHostContext["backend"]["sessions"],
): NshHostContext {
	return {
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		emitEvent: () => undefined,
		backend: {
			...(sessions ? { sessions } : {}),
			projectTrust: { read: () => ({ trusted: true }) } as unknown as NonNullable<
				NshHostContext["backend"]["projectTrust"]
			>,
		},
	};
}

async function writeUpstreamEntry(agentDir: string, key: string, latestCommitSha: string) {
	const p = resolveUpstreamCachePath(agentDir);
	await mkdir(join(p, ".."), { recursive: true });
	await writeFile(
		p,
		JSON.stringify({
			schemaVersion: 1,
			entries: { [key]: { latestCommitSha, checkedAt: new Date().toISOString() } },
		}),
	);
}

it("R2-P0-A1: globally disabled pack recommends global enable and fails closed on project-only enable", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeSandbox(onTestFinished, "drone-r3-p0a1-");
	const tx = new PluginInstallTransactionManager(agentDir);
	const litPack = getSciencePack("literature");
	if (!litPack) throw new Error("missing literature pack");
	const manifest = buildBuiltinPackManifest(litPack);
	const installed = await tx.install({
		manifest,
		files: [],
		scope: "global",
		expectedPreviewDigest: computePreviewDigest({ manifest, files: [], scope: "global" }),
	});
	await tx.toggle({ installId: installed.record.installId, enabled: false });

	const resolved = resolveTrustedProposalTarget(agentDir, cwd, "enable_existing", "pack:builtin:literature", {
		projectTrusted: true,
	});
	expect(resolved.ok).toBe(true);
	if (!resolved.ok) return;
	expect(resolved.target.context.currentlyDisabledGlobally).toBe(true);
	expect(buildResourceProposalOptions(resolved.target.context, "proj").map((o) => o.effect)).toEqual([
		"resource_enable_global",
		"resource_dismiss_session",
	]);

	const badEnable = await applyApprovedResourceProposal(resolved.target, "resource_enable_project", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(agentDir, cwd),
	});
	expect(badEnable).toMatchObject({
		applied: false,
		error: "APPROVAL_BINDING_DRIFT",
		requiresRePreview: true,
	});

	const okEnable = await applyApprovedResourceProposal(resolved.target, "resource_enable_global", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(agentDir, cwd),
		reloadMcpSessions: vi.fn(async () => ({ reloaded: 1, deferred: 0, failed: [], matchedSessions: 1 })),
	});
	expect(okEnable).toMatchObject({ applied: true, scope: "global", reloaded: true });
});

it("R2-P0-A2: project-scoped plugin upgrade reloads project cwd and preserves project scope", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeSandbox(onTestFinished, "drone-r3-p0a2-");
	const tx = new PluginInstallTransactionManager(agentDir);
	const genPack = getSciencePack("genomics");
	if (!genPack) throw new Error("missing genomics pack");
	const manifest = buildBuiltinPackManifest(genPack);
	const installed = await tx.install({
		manifest,
		files: [],
		scope: "project",
		projectCwd: cwd,
		expectedPreviewDigest: computePreviewDigest({ manifest, files: [], scope: "project", projectCwd: cwd }),
		upstream: { repo: "google-deepmind/science-skills", ref: "main", commitSha: "1".repeat(40) },
	});
	const nextSha = "c".repeat(40);
	await writeUpstreamEntry(agentDir, makeUpstreamKey("google-deepmind", "science-skills", "main"), nextSha);

	const upd = resolveTrustedProposalTarget(
		agentDir,
		cwd,
		"update_upstream",
		`update:${installed.record.installId}`,
		{ projectTrusted: true },
	);
	expect(upd).toMatchObject({ ok: true });
	if (!upd.ok) return;
	const reloadMcp = vi.fn(async () => ({ reloaded: 1, deferred: 0, failed: [], matchedSessions: 1 }));
	const res = await applyApprovedResourceProposal(upd.target, "resource_update", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(agentDir, cwd),
		reloadMcpSessions: reloadMcp,
		sciencePackFetcher: async (skillId, sourceUrl) => {
			const content = Buffer.from(`---\nname: ${skillId}\n---\n# ${skillId}\n`);
			return {
				sourceUrl,
				subdirPath: `skills/${skillId}`,
				skippedUnsupported: [],
				files: [
					{
						relativePath: "SKILL.md",
						content,
						sizeBytes: content.byteLength,
						sha256: createHash("sha256").update(content).digest("hex"),
						isText: true,
					},
				],
				commitSha: nextSha,
				hasScripts: false,
				license: "Apache-2.0",
			};
		},
	});
	expect(res).toMatchObject({ applied: true, scope: "project", reloaded: true });
	expect(reloadMcp).toHaveBeenCalledWith(cwd);
});

it("R2-P0-B1: zero-matched sessions never fake reloaded:true and all-skipped skills.update returns ALREADY_UP_TO_DATE", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeSandbox(onTestFinished, "drone-r3-p0b1-");
	const emptyAg = join(agentDir, "empty-ag");
	await mkdir(emptyAg, { recursive: true });
	const packTarget = resolveTrustedProposalTarget(
		agentDir,
		cwd,
		"install_missing",
		"pack:builtin:literature",
		{
			projectTrusted: true,
		},
	);
	expect(packTarget.ok).toBe(true);
	if (!packTarget.ok) return;
	const zeroReload = await applyApprovedResourceProposal(packTarget.target, "resource_install_global", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(agentDir, cwd),
		reloadMcpSessions: vi.fn(async () => ({ reloaded: 0, deferred: 0, failed: [], matchedSessions: 0 })),
		localPluginRoots: [emptyAg],
	});
	expect(zeroReload).toMatchObject({
		applied: true,
		reloaded: false,
		matchedSessions: 0,
		sourceOrigin: "drone_bundled",
	});

	const skillDir = join(agentDir, "skills", "already-fresh-skill");
	await mkdir(skillDir, { recursive: true });
	await writeFile(join(skillDir, "SKILL.md"), "---\nname: already-fresh-skill\n---\n# Fresh\n");
	const lockBase = {
		version: 1,
		sourceUrl: "https://github.com/K-Dense-AI/scientific-agent-skills/tree/main/skills/fresh",
		sourceRepo: "K-Dense-AI/scientific-agent-skills",
		ref: "main",
	};
	await writeFile(
		join(skillDir, ".drone-source.json"),
		JSON.stringify({ ...lockBase, commitSha: "a".repeat(40) }),
	);
	await writeUpstreamEntry(
		agentDir,
		makeUpstreamKey("K-Dense-AI", "scientific-agent-skills", "main"),
		"b".repeat(40),
	);
	const updSkill = resolveTrustedProposalTarget(
		agentDir,
		cwd,
		"update_upstream",
		"update:already-fresh-skill",
		{ projectTrusted: true },
	);
	expect(updSkill.ok).toBe(true);
	if (!updSkill.ok) return;
	await writeFile(
		join(skillDir, ".drone-source.json"),
		JSON.stringify({ ...lockBase, commitSha: "b".repeat(40) }),
	);
	const skipped = await executeVerifiedMutation(updSkill.target, "global", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(agentDir, cwd),
	});
	expect(skipped).toMatchObject({ applied: false, failureCode: "ALREADY_UP_TO_DATE" });
});

it("R2-P0-B2a: redundancy handlers surface reloadError instead of swallowing reload failures", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeSandbox(onTestFinished, "drone-r3-p0b2a-");
	const legacyDir = join(agentDir, "skills", "alphagenome_single_variant_analysis");
	const activeDir = join(agentDir, "skills", "alphagenome_model");
	await Promise.all([mkdir(legacyDir, { recursive: true }), mkdir(activeDir, { recursive: true })]);
	await writeFile(join(legacyDir, "SKILL.md"), "# Legacy\n");
	await writeFile(
		join(legacyDir, ".drone-source.json"),
		JSON.stringify({ version: 1, sourceUrl: "https://example.org" }),
	);
	await writeFile(join(activeDir, "SKILL.md"), "# Active\n");
	const handlers = skillSettings(
		makeNshCtx(agentDir, cwd, {
			reloadMcpSessions: async () => {
				throw new Error("session reload exploded");
			},
		} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>),
	);
	const archRes = (await handlers["skills.archiveRedundant"]?.({
		itemIds: ["skill:alphagenome_single_variant_analysis"],
	})) as { archiveId: string; reloadError?: string };
	expect(archRes.reloadError).toContain("session reload exploded");
	const restRes = (await handlers["skills.restoreArchive"]?.({ archiveId: archRes.archiveId })) as {
		reloadError?: string;
	};
	expect(restRes.reloadError).toContain("session reload exploded");
});

it("R2-P0-B2b: real-time resource_proposal_receipt emits on host bus with requestId and sessionId", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeSandbox(onTestFinished, "drone-r3-p0b2b-");
	const emptyAg = join(agentDir, "empty-ag");
	await mkdir(emptyAg, { recursive: true });
	const receipts: ResourceProposalReceiptEvent[] = [];
	onTestFinished(subscribeResourceProposalReceipt((ev) => receipts.push(ev)));
	const approvals = new ApprovalService();
	const gate = approvals.createGate();
	gate.bindSession("sess-r3-live");
	approvals.register("sess-r3-live", gate);
	const unsubReq = approvals.onRequest((req) => {
		approvals.respondContextual(req.id, { optionId: "install_global" });
	});
	onTestFinished(() => {
		unsubReq();
		approvals.dispose();
	});
	const res = await executeResourceProposal(
		{ proposalType: "install_missing", targetId: "pack:builtin:compute", reason: "Need compute pack" },
		{
			agentDir,
			cwd,
			sessionId: "sess-r3-live",
			projectTrusted: true,
			nshCtx: makeNshCtx(agentDir, cwd),
			confirm: (t, m, meta) => gate.confirm(t, m, meta),
			reloadMcpSessions: vi.fn(async () => ({ reloaded: 1, deferred: 0, failed: [], matchedSessions: 1 })),
			localPluginRoots: [emptyAg],
		},
		createResourceProposalSessionState(),
	);
	expect(res).toMatchObject({ proposed: true, applied: true, reloaded: true });
	expect(receipts).toHaveLength(1);
	expect(receipts[0]).toMatchObject({
		type: "resource_proposal_receipt",
		sessionId: "sess-r3-live",
		receipt: {
			targetId: "pack:builtin:compute",
			applied: true,
			effectiveScope: "global",
			reloaded: true,
			matchedSessions: 1,
			sourceOrigin: "drone_bundled",
		},
	});
	expect(typeof receipts[0]?.requestId).toBe("string");
});

it("R2-P0-C: protects unowned and user-edited research-packs/* leaves while allowing intact managed or bundled-hash leaves", async ({
	onTestFinished,
}) => {
	const { agentDir } = await makeSandbox(onTestFinished, "drone-r3-p0c-");
	const genPack = getSciencePack("genomics");
	if (!genPack) throw new Error("missing genomics pack");
	const manifest = buildBuiltinPackManifest(genPack);
	const files = validateSourceTreeEntries(
		manifest.skills.map((s) => ({
			relativePath: `skills/${s.id}/SKILL.md`,
			content: Buffer.from(`---\nname: ${s.id}\n---\n# ${s.id}\n`),
		})),
	);
	await new PluginInstallTransactionManager(agentDir).install({
		manifest,
		files,
		scope: "global",
		expectedPreviewDigest: computePreviewDigest({ manifest, files, scope: "global" }),
	});
	const rel = "research-packs/bioskills/clinvar-lookup";
	const unownedDir = join(agentDir, "skills", rel);
	await mkdir(unownedDir, { recursive: true });
	await writeFile(join(unownedDir, "SKILL.md"), "# My custom ClinVar notes\n");
	expect(auditRedundancy(agentDir).protectedItems.some((i) => i.relativePath === rel)).toBe(true);
	await expect(archiveRedundant(agentDir, [`skill:${rel}`])).rejects.toMatchObject({
		code: "PROTECTED_ITEM",
	});

	const origMd = "# Managed original\n";
	const origSha = createHash("sha256").update(origMd).digest("hex");
	await writeFile(
		join(unownedDir, ".drone-source.json"),
		JSON.stringify({
			version: 1,
			sourceUrl: "https://example.org",
			files: [{ path: "SKILL.md", sha256: origSha }],
		}),
	);
	await writeFile(join(unownedDir, "SKILL.md"), "# User manually edited!\n");
	expect(auditRedundancy(agentDir).protectedItems.some((i) => i.relativePath === rel)).toBe(true);

	await writeFile(join(unownedDir, "SKILL.md"), origMd);
	expect(auditRedundancy(agentDir).archivableItems.some((i) => i.relativePath === rel)).toBe(true);

	const bundledClinvarFiles = loadBundledScienceSkills().get("clinvar_database") ?? [];
	expect(bundledClinvarFiles.length).toBeGreaterThan(0);
	await rm(unownedDir, { recursive: true, force: true });
	for (const f of bundledClinvarFiles) {
		const dest = join(unownedDir, f.relativePath);
		await mkdir(join(dest, ".."), { recursive: true });
		await writeFile(dest, f.content);
	}
	expect(auditRedundancy(agentDir).archivableItems.some((i) => i.relativePath === rel)).toBe(true);
});
