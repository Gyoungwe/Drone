import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResourceProposalReceiptEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import { expect, it, vi } from "vitest";
import { subscribeResourceProposalReceipt } from "../extensions/host-ui-event-bridges";
import { mapPermissionRequest } from "../nsh-host/events-bridge-dispatch";
import { skillSettings } from "../nsh-host/handlers/skills";
import type { NshHostContext } from "../nsh-host/types";
import { ApprovalService } from "../services/approvals";
import { buildBuiltinPackManifest } from "./command-index";
import { computePreviewDigest, PluginInstallTransactionManager } from "./install-transaction";
import { archiveRedundant } from "./redundancy-archive";
import { auditRedundancy } from "./redundancy-auditor";
import { computePluginAvailability, PluginRegistryStore } from "./registry";
import { applyApprovedResourceProposal } from "./resource-proposal-apply";
import {
	createResourceProposalSessionState,
	executeResourceProposal,
	resolveTrustedProposalTarget,
} from "./resource-proposal-engine";
import { loadBundledScienceSkills } from "./science-bundled-source";
import { materializeBuiltinPackFiles, resolveScienceCacheDir } from "./science-fetch";
import { getSciencePack } from "./science-packs";
import { validateSourceTreeEntries } from "./source-tree";
import { makeUpstreamKey, resolveUpstreamCachePath } from "./upstream-tracker";

function requirePack(id: string) {
	const pack = getSciencePack(id);
	if (!pack) throw new Error(`missing pack: ${id}`);
	return pack;
}

async function makeSandbox(onTestFinished: (fn: () => Promise<void> | void) => void, prefix: string) {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const agentDir = join(root, "agent");
	const cwd = join(root, "proj-a");
	const otherCwd = join(root, "proj-b");
	await Promise.all([
		mkdir(agentDir, { recursive: true }),
		mkdir(cwd, { recursive: true }),
		mkdir(otherCwd, { recursive: true }),
	]);
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	return { root, agentDir, cwd, otherCwd };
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

function makeSkillBundle(skillId: string, sourceUrl: string, commitSha: string) {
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
		commitSha,
		hasScripts: false,
		license: "Apache-2.0",
	};
}

it("R2-P0-A: global+project disabled pack activates in cwd while preserving otherCwd disable and rejects out-of-lock drift", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd, otherCwd } = await makeSandbox(onTestFinished, "drone-r3-adv-a1-");
	const tx = new PluginInstallTransactionManager(agentDir);
	const manifest = buildBuiltinPackManifest(requirePack("literature"));
	const { record } = await tx.install({
		manifest,
		files: [],
		scope: "global",
		expectedPreviewDigest: computePreviewDigest({ manifest, files: [], scope: "global" }),
	});
	await tx.toggle({ installId: record.installId, enabled: false, cwd });
	await tx.toggle({ installId: record.installId, enabled: false, cwd: otherCwd });
	await tx.toggle({ installId: record.installId, enabled: false });
	await expect(
		tx.toggle({ installId: record.installId, enabled: true, expectedDisabledProjects: [otherCwd] }),
	).rejects.toMatchObject({ code: "APPROVAL_BINDING_DRIFT" });

	const resolved = resolveTrustedProposalTarget(agentDir, cwd, "enable_existing", "pack:builtin:literature", {
		projectTrusted: true,
	});
	expect(resolved.ok).toBe(true);
	if (!resolved.ok) return;
	const ok = await applyApprovedResourceProposal(resolved.target, "resource_enable_global", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(agentDir, cwd),
		reloadMcpSessions: vi.fn(async () => ({ reloaded: 1, deferred: 0, failed: [], matchedSessions: 1 })),
	});
	expect(ok).toMatchObject({ applied: true, scope: "global", reloaded: true });
	const rec = new PluginRegistryStore(agentDir).read().plugins.find((p) => p.installId === record.installId);
	expect(computePluginAvailability(rec, { cwd }).enabledInProject).toBe(true);
	expect(computePluginAvailability(rec, { cwd: otherCwd }).enabledInProject).toBe(false);
});

it("R2-P0-A: concurrent plugin removal during async update fails closed inside tx.install lock", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeSandbox(onTestFinished, "drone-r3-adv-a2-");
	const tx = new PluginInstallTransactionManager(agentDir);
	const manifest = buildBuiltinPackManifest(requirePack("literature"));
	const { record } = await tx.install({
		manifest,
		files: [],
		scope: "global",
		expectedPreviewDigest: computePreviewDigest({ manifest, files: [], scope: "global" }),
		upstream: { repo: "google-deepmind/science-skills", ref: "main", commitSha: "1".repeat(40) },
	});
	const nextSha = "d".repeat(40);
	const cachePath = resolveUpstreamCachePath(agentDir);
	await mkdir(join(cachePath, ".."), { recursive: true });
	const key = makeUpstreamKey("google-deepmind", "science-skills", "main");
	await writeFile(
		cachePath,
		JSON.stringify({ schemaVersion: 1, entries: { [key]: { latestCommitSha: nextSha } } }),
	);
	const upd = resolveTrustedProposalTarget(agentDir, cwd, "update_upstream", `update:${record.installId}`, {
		projectTrusted: true,
	});
	expect(upd.ok).toBe(true);
	if (!upd.ok) return;
	let removed = false;
	const res = await applyApprovedResourceProposal(upd.target, "resource_update", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(agentDir, cwd),
		sciencePackFetcher: async (id, url) => {
			if (!removed) {
				removed = true;
				await tx.remove(record.installId);
			}
			return makeSkillBundle(id, url, nextSha);
		},
	});
	expect(res).toMatchObject({ applied: false, error: "APPROVAL_BINDING_DRIFT", requiresRePreview: true });
	expect(new PluginRegistryStore(agentDir).read().plugins).toHaveLength(0);
});

it("R2-P0-B: receipts redact secrets and absolute paths, and abort-throw yields CANCELLED", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeSandbox(onTestFinished, "drone-r3-adv-b-");
	const emptyAg = join(agentDir, "empty-ag");
	await mkdir(emptyAg, { recursive: true });
	const receipts: ResourceProposalReceiptEvent[] = [];
	onTestFinished(subscribeResourceProposalReceipt((ev) => receipts.push(ev)));
	const approvals = new ApprovalService();
	const gate = approvals.createGate();
	gate.bindSession("sess-leak");
	approvals.register("sess-leak", gate);
	const offReq = approvals.onRequest((r) =>
		approvals.respondContextual(r.id, { optionId: "install_global" }),
	);
	onTestFinished(() => {
		offReq();
		approvals.dispose();
	});
	await executeResourceProposal(
		{ proposalType: "install_missing", targetId: "pack:builtin:compute", reason: "Check redaction" },
		{
			agentDir,
			cwd,
			sessionId: "sess-leak",
			projectTrusted: true,
			nshCtx: makeNshCtx(agentDir, cwd),
			confirm: (t, m, meta) => gate.confirm(t, m, meta),
			reloadMcpSessions: vi.fn(async () => {
				throw new Error(
					"ENOENT /Users/alice/secret/.pi/mcp.json C:\\Users\\alice\\k.txt Bearer sk-ant-secret12345678901234",
				);
			}),
			localPluginRoots: [emptyAg],
		},
		createResourceProposalSessionState(),
	);
	const errText = receipts[0]?.receipt.reloadError ?? "";
	expect(errText).not.toContain("/Users/alice");
	expect(errText).not.toContain("C:\\Users\\alice");
	expect(errText).not.toContain("sk-ant-secret");
	expect(errText).toContain("[path]");
	expect(errText).toContain("[redacted]");

	const ac = new AbortController();
	const aborted = await executeResourceProposal(
		{ proposalType: "install_missing", targetId: "pack:builtin:genomics", reason: "Abort test" },
		{
			agentDir,
			cwd,
			projectTrusted: true,
			nshCtx: makeNshCtx(agentDir, cwd),
			signal: ac.signal,
			confirm: async () => {
				ac.abort();
				throw new Error("AbortError");
			},
		},
		createResourceProposalSessionState(),
	);
	expect(aborted).toMatchObject({ applied: false, cancelled: true, errorCode: "CANCELLED" });
});

it("R2-P0-B: skills.archiveRedundant redacts secrets in reloadError", async ({ onTestFinished }) => {
	const { agentDir, cwd } = await makeSandbox(onTestFinished, "drone-r3-adv-b2-");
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
				throw new Error("Reload failed Bearer sk-ant-supersecret9876543210");
			},
		} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>),
	);
	const res = (await handlers["skills.archiveRedundant"]?.({
		itemIds: ["skill:alphagenome_single_variant_analysis"],
	})) as { reloadError?: string };
	expect(res.reloadError).toBeTruthy();
	expect(res.reloadError).not.toContain("sk-ant-supersecret");
});

it("R2-P0-C: protects research-packs leaves with extra user files, inner symlinks, or unavailable scope replacements", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwd } = await makeSandbox(onTestFinished, "drone-r3-adv-c-");
	const manifest = buildBuiltinPackManifest(requirePack("genomics"));
	const tx = new PluginInstallTransactionManager(agentDir);
	const projInst = await tx.install({
		manifest,
		files: [],
		scope: "project",
		projectCwd: cwd,
		expectedPreviewDigest: computePreviewDigest({ manifest, files: [], scope: "project", projectCwd: cwd }),
	});
	const rel = "research-packs/bioskills/clinvar-lookup";
	const leafDir = join(agentDir, "skills", rel);
	await mkdir(leafDir, { recursive: true });
	const origMd = "# Managed\n";
	await writeFile(join(leafDir, "SKILL.md"), origMd);
	await writeFile(
		join(leafDir, ".drone-source.json"),
		JSON.stringify({
			version: 1,
			sourceUrl: "https://example.org",
			files: [{ path: "SKILL.md", sha256: createHash("sha256").update(origMd).digest("hex") }],
		}),
	);
	expect(auditRedundancy(agentDir, { cwd }).archivableItems).toHaveLength(0);

	await tx.remove(projInst.record.installId);
	const files = validateSourceTreeEntries(
		manifest.skills.map((s) => ({
			relativePath: `skills/${s.id}/SKILL.md`,
			content: Buffer.from(`---\nname: ${s.id}\n---\n# ${s.id}\n`),
		})),
	);
	const globInst = await tx.install({
		manifest,
		files,
		scope: "global",
		expectedPreviewDigest: computePreviewDigest({ manifest, files, scope: "global" }),
	});
	await tx.toggle({ installId: globInst.record.installId, enabled: false, cwd });
	expect(auditRedundancy(agentDir, { cwd }).archivableItems).toHaveLength(0);

	await tx.toggle({ installId: globInst.record.installId, enabled: true, cwd });
	await writeFile(join(leafDir, "my_lab_notes.md"), "proprietary lab notes\n");
	expect(auditRedundancy(agentDir, { cwd }).protectedItems.some((i) => i.relativePath === rel)).toBe(true);
	await expect(archiveRedundant(agentDir, [`skill:${rel}`])).rejects.toMatchObject({
		code: "PROTECTED_ITEM",
	});

	const bundledMd = loadBundledScienceSkills()
		.get("clinvar_database")
		?.find((f) => f.relativePath === "SKILL.md");
	await rm(join(leafDir, ".drone-source.json"), { force: true });
	if (bundledMd) await writeFile(join(leafDir, "SKILL.md"), bundledMd.content);
	expect(auditRedundancy(agentDir, { cwd }).protectedItems.some((i) => i.relativePath === rel)).toBe(true);

	await rm(join(leafDir, "my_lab_notes.md"), { force: true });
	const extTarget = join(root, "outside-leaf");
	await mkdir(extTarget, { recursive: true });
	await symlink(
		extTarget,
		join(leafDir, "linked-ref"),
		process.platform === "win32" ? "junction" : undefined,
	);
	expect(auditRedundancy(agentDir, { cwd }).protectedItems.some((i) => i.relativePath === rel)).toBe(true);
});

it("R2-P0-D: fetcher with partially cached bundled skills preserves mixed origin", async ({
	onTestFinished,
}) => {
	const { root, agentDir } = await makeSandbox(onTestFinished, "drone-r3-adv-d-");
	const emptyAg = join(root, "empty-ag");
	await mkdir(emptyAg, { recursive: true });
	const computePack = requirePack("compute");
	const firstSkill = computePack.skills[0];
	if (!firstSkill) throw new Error("missing first skill");
	await materializeBuiltinPackFiles(agentDir, computePack, { localPluginRoots: [emptyAg] });
	await rm(join(resolveScienceCacheDir(agentDir), "skills", firstSkill), { recursive: true, force: true });
	const mixedRes = await materializeBuiltinPackFiles(agentDir, computePack, {
		localPluginRoots: [emptyAg],
		fetcher: async (id, url) => makeSkillBundle(id, url, "e".repeat(40)),
	});
	expect(mixedRes.sourceOrigin).toBe("mixed");
});

it("P2-1 + P2-2: deep BiDi/proto fail-closed + payload sanitization and local_ag symlink rejection", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwd } = await makeSandbox(onTestFinished, "drone-r3-adv-p2-");
	const deepMeta = JSON.parse(
		'{"note":"ok\\u202E","nested":{"__proto__":{"polluted":true},"constructor":"x","prototype":"y"}}',
	);
	const ev = mapPermissionRequest({
		id: "req-deep",
		sessionId: "s1",
		kind: "other",
		title: "Install \u202Epack",
		message: "Safe \u2066override\u2069",
		scenario: "resource_proposal",
		resourceProposalContext: {
			proposalType: "install_missing",
			targetId: "pack:builtin:compute",
			securityBadge: "内置科研包 · 安全校验通过",
			metadata: deepMeta,
		},
	});
	expect(ev.risk).toBe("high");
	expect(ev.subject).toBe("Install pack");
	expect(ev.notes).toBe("Safe override");
	const meta = ev.resourceProposalContext?.metadata as Record<string, Record<string, unknown>> | undefined;
	const nested = meta?.nested;
	expect(Object.hasOwn(nested ?? {}, "__proto__")).toBe(false);
	expect(Object.hasOwn(nested ?? {}, "constructor")).toBe(false);
	expect(Object.hasOwn(nested ?? {}, "prototype")).toBe(false);

	const agDir = join(root, "ag-plugins");
	const pluginDir = join(agDir, "sym-plugin");
	const extSkill = join(root, "ext-skill");
	await Promise.all([
		mkdir(join(pluginDir, "skills"), { recursive: true }),
		mkdir(extSkill, { recursive: true }),
	]);
	await writeFile(join(pluginDir, "plugin.json"), JSON.stringify({ name: "sym-plugin", version: "1.0.0" }));
	await writeFile(join(extSkill, "SKILL.md"), "# Outside\n");
	await symlink(
		extSkill,
		join(pluginDir, "skills", "escaped"),
		process.platform === "win32" ? "junction" : undefined,
	);
	expect(
		resolveTrustedProposalTarget(agentDir, cwd, "install_missing", "local_ag:sym-plugin", {
			projectTrusted: true,
			localAgPluginsDir: agDir,
		}).ok,
	).toBe(false);
});
