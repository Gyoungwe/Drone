import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import type { ResourceProposalReceiptEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import { makeCapabilityAcquireTool } from "@gyoungwe/drone-harness";
import { expect, it, vi } from "vitest";
import { attachCapabilityAcquireBridge } from "../extensions/capability-acquire-bridge";
import type { EventBus } from "../extensions/host-events";
import { subscribeResourceProposalReceipt } from "../extensions/host-ui-event-bridges";
import { createRedundancyHandlers } from "../nsh-host/handlers/skills-redundancy-handlers";
import type { NshHostContext } from "../nsh-host/types";
import { ApprovalService } from "../services/approvals";
import { createEventBus } from "../session-engine/sdk";
import { buildSidecarThemeTokens, renderPreloadScript } from "../sidecars/preload-bridge";
import { DATASET_UI_HELPERS_JS } from "../sidecars/viewers/viewer-dataset-ui";
import { buildBuiltinPackManifest } from "./command-index";
import type { GrantService } from "./grant-service";
import { computePreviewDigest, PluginInstallTransactionManager } from "./install-transaction";
import { archiveRedundant, restoreArchive } from "./redundancy-archive";
import { moveDir } from "./redundancy-archive-fs";
import { auditRedundancy } from "./redundancy-auditor";
import { resolveLocalAgProposalTargetSync } from "./resource-proposal-binding";
import { createResourceProposalSessionState, executeResourceProposal } from "./resource-proposal-engine";
import { loadBundledScienceSkills } from "./science-bundled-source";
import { getSciencePack } from "./science-packs";
import { validateSourceTreeEntries } from "./source-tree";
import { makeUpstreamKey, resolveUpstreamCachePath } from "./upstream-tracker";

const LEAF_REL = "research-packs/bioskills/clinvar-lookup";
const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const makeSkillFiles = (ids: readonly string[]) =>
	validateSourceTreeEntries(
		ids.map((id) => ({
			relativePath: `skills/${id}/SKILL.md`,
			content: Buffer.from(`---\nname: ${id}\n---\n# ${id}\n`),
		})),
	);

async function makeSandbox(onTestFinished: (fn: () => Promise<void> | void) => void, prefix: string) {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const [agentDir, cwdA, cwdB] = [join(root, "agent"), join(root, "proj-a"), join(root, "proj-b")];
	await Promise.all([join(agentDir, "skills"), cwdA, cwdB].map((d) => mkdir(d, { recursive: true })));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	return { root, agentDir, cwdA, cwdB };
}

const makeNshCtx = (
	agentDir: string,
	cwd: string,
	sessions?: NshHostContext["backend"]["sessions"],
): NshHostContext => ({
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
});

async function seedManagedClinvarLeaf(agentDir: string) {
	const dir = join(agentDir, "skills", LEAF_REL);
	const md = "# Managed ClinVar\n";
	await mkdir(dir, { recursive: true });
	const lock = {
		version: 1,
		sourceUrl: "https://example.org",
		files: [{ path: "SKILL.md", sha256: sha256(md) }],
	};
	await Promise.all([
		writeFile(join(dir, "SKILL.md"), md),
		writeFile(join(dir, ".drone-source.json"), JSON.stringify(lock)),
	]);
}

async function installPack(
	agentDir: string,
	packId: "genomics" | "literature",
	withFiles = true,
	commitSha?: string,
) {
	const pack = getSciencePack(packId);
	if (!pack) throw new Error(`missing pack: ${packId}`);
	const manifest = buildBuiltinPackManifest(pack);
	const files = withFiles ? makeSkillFiles(manifest.skills.map((s) => s.id)) : [];
	const tx = new PluginInstallTransactionManager(agentDir);
	const res = await tx.install({
		manifest,
		files,
		scope: "global",
		expectedPreviewDigest: computePreviewDigest({ manifest, files, scope: "global" }),
		...(commitSha ? { upstream: { repo: "google-deepmind/science-skills", ref: "main", commitSha } } : {}),
	});
	return { tx, installId: res.record.installId };
}

function makeAutoApprovals(sessionId: string, optionId: string, onTestFinished: (fn: () => void) => void) {
	const approvals = new ApprovalService();
	const gate = approvals.createGate();
	gate.bindSession(sessionId);
	approvals.register(sessionId, gate);
	const offReq = approvals.onRequest((r) => approvals.respondContextual(r.id, { optionId }));
	onTestFinished(() => {
		offReq();
		approvals.dispose();
	});
	return gate;
}

it("R3-C1: rejects manifest-only/empty/symlink replacements and protects disabledProjects when cwd is omitted", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwdA, cwdB } = await makeSandbox(onTestFinished, "drone-r4-c1-");
	await seedManagedClinvarLeaf(agentDir);
	const { tx, installId } = await installPack(agentDir, "genomics", false);
	expect(auditRedundancy(agentDir).archivableItems).toHaveLength(0);

	const clinvarDir = join(agentDir, "skills", "clinvar_database");
	await mkdir(clinvarDir, { recursive: true });
	await writeFile(join(clinvarDir, "SKILL.md"), "");
	expect(auditRedundancy(agentDir).archivableItems).toHaveLength(0);

	const extDir = join(root, "outside-skill-dir");
	await mkdir(extDir, { recursive: true });
	await writeFile(join(extDir, "SKILL.md"), "# Outside\n");
	await rm(clinvarDir, { recursive: true, force: true });
	await symlink(extDir, clinvarDir, process.platform === "win32" ? "junction" : "dir");
	expect(auditRedundancy(agentDir).archivableItems).toHaveLength(0);
	await rm(clinvarDir, { recursive: true, force: true });
	await mkdir(clinvarDir, { recursive: true });
	try {
		await symlink(join(extDir, "SKILL.md"), join(clinvarDir, "SKILL.md"));
		expect(auditRedundancy(agentDir).archivableItems).toHaveLength(0);
	} catch (err) {
		if (process.platform !== "win32" || (err as NodeJS.ErrnoException)?.code !== "EPERM") throw err;
	}
	await rm(join(clinvarDir, "SKILL.md"), { force: true });
	await writeFile(join(clinvarDir, "SKILL.md"), "---\nname: clinvar_database\n---\n# Real\n");
	await tx.toggle({ installId, enabled: false, cwd: cwdA });
	expect(auditRedundancy(agentDir).archivableItems).toHaveLength(0);
	expect(auditRedundancy(agentDir, { cwd: cwdA }).archivableItems).toHaveLength(0);
	expect(auditRedundancy(agentDir, { cwd: cwdB }).archivableItems.map((i) => i.id)).toContain(
		`skill:${LEAF_REL}`,
	);
	const handlers = createRedundancyHandlers(makeNshCtx(agentDir, cwdA));
	const auditB = (await handlers["skills.auditRedundancy"]?.({ cwd: cwdB })) as {
		archivableItems: Array<{ id: string }>;
	};
	expect(auditB.archivableItems.map((i) => i.id)).toContain(`skill:${LEAF_REL}`);
	await expect(
		handlers["skills.archiveRedundant"]?.({ itemIds: [`skill:${LEAF_REL}`], cwd: cwdA }),
	).rejects.toMatchObject({ code: "PROTECTED_ITEM" });
});

it("R3-C2a+b: root .notes/README blocks whole-pack archive while preserving safe leaf, and snapshot enforces 1:1 files", async ({
	onTestFinished,
}) => {
	const { agentDir } = await makeSandbox(onTestFinished, "drone-r4-c2ab-");
	await installPack(agentDir, "genomics", true);
	await seedManagedClinvarLeaf(agentDir);
	const packRoot = join(agentDir, "skills", "research-packs", "bioskills");
	const hasPackProt = () =>
		auditRedundancy(agentDir).protectedItems.some((i) => i.relativePath === "research-packs/bioskills");

	await writeFile(join(packRoot, ".notes"), "my lab secrets\n");
	const rNotes = auditRedundancy(agentDir);
	expect(rNotes.protectedItems.some((i) => i.relativePath === "research-packs/bioskills")).toBe(true);
	expect(rNotes.archivableItems.some((i) => i.relativePath === LEAF_REL)).toBe(true);
	await expect(archiveRedundant(agentDir, ["pack:research-packs/bioskills"])).rejects.toMatchObject({
		code: "PROTECTED_ITEM",
	});
	await rm(join(packRoot, ".notes"), { force: true });
	await writeFile(join(packRoot, "README.md"), "# User custom README\n");
	expect(hasPackProt()).toBe(true);

	const bundled = loadBundledScienceSkills().get("clinvar_database") ?? [];
	expect(bundled.length).toBeGreaterThan(1);
	const leafDir = join(packRoot, "clinvar-lookup");
	await rm(leafDir, { recursive: true, force: true });
	await mkdir(leafDir, { recursive: true });
	const onlyMd = bundled.find((f) => f.relativePath === "SKILL.md");
	if (onlyMd) await writeFile(join(leafDir, "SKILL.md"), onlyMd.content);
	expect(auditRedundancy(agentDir).protectedItems.some((i) => i.relativePath === LEAF_REL)).toBe(true);
	for (const f of bundled) {
		const dest = join(leafDir, f.relativePath);
		await mkdir(join(dest, ".."), { recursive: true });
		await writeFile(dest, f.content);
	}
	expect(auditRedundancy(agentDir).archivableItems.some((i) => i.relativePath === LEAF_REL)).toBe(true);
});

it("R3-C2c: distinguishes RESTORE_NAME_CONFLICT (untouched) from PARTIAL_RESTORE (triggers reload + redacts)", async ({
	onTestFinished,
}) => {
	const { agentDir, cwdA } = await makeSandbox(onTestFinished, "drone-r4-c2c-");
	await installPack(agentDir, "genomics", true);
	await seedManagedClinvarLeaf(agentDir);
	const arch = await archiveRedundant(agentDir, [`skill:${LEAF_REL}`]);

	await mkdir(join(agentDir, "skills", LEAF_REL), { recursive: true });
	await writeFile(join(agentDir, "skills", LEAF_REL, "SKILL.md"), "# Existing\n");
	await expect(restoreArchive(agentDir, arch.archiveId)).rejects.toMatchObject({
		code: "RESTORE_NAME_CONFLICT",
		conflictPaths: [LEAF_REL],
	});
	expect(existsSync(join(arch.archiveDir, "items", LEAF_REL, "SKILL.md"))).toBe(true);
	await rm(join(agentDir, "skills", LEAF_REL), { recursive: true, force: true });

	const partialRes = await restoreArchive(agentDir, arch.archiveId, undefined, {
		moveDirImpl: async (src, dest, onCommitted, onVerified) => {
			await moveDir(src, dest, onCommitted, onVerified);
			return { crossDevicePartialCleanupError: new Error("EACCES /Users/alice/tmp") };
		},
	});
	expect(partialRes).toMatchObject({
		status: "partial_restore",
		errorCode: "PARTIAL_RESTORE",
		restoredItems: [`skill:${LEAF_REL}`],
		remainingItems: [],
	});
	expect(partialRes.cleanupError).not.toContain("Users/alice");
	const arch2 = await archiveRedundant(agentDir, [`skill:${LEAF_REL}`]);
	const reloadMcp = vi.fn(async () => ({
		reloaded: 1,
		deferred: 0,
		matchedSessions: 1,
		failed: [{ sessionId: "s1", error: "EIO /Users/alice/k Bearer sk-ant-secret12345678901234" }],
	}));
	const sessions = { reloadMcpSessions: reloadMcp } as unknown as NonNullable<
		NshHostContext["backend"]["sessions"]
	>;
	const handlers = createRedundancyHandlers(makeNshCtx(agentDir, cwdA, sessions));
	const restored = (await handlers["skills.restoreArchive"]?.({ archiveId: arch2.archiveId })) as {
		status: string;
		reloadError?: string;
	};
	expect(restored.status).toBe("restored");
	expect(reloadMcp).toHaveBeenCalledTimes(1);
	expect(restored.reloadError).not.toContain("Users/alice");
	expect(restored.reloadError).not.toContain("sk-ant-secret");
});

it("R3-B1: deterministic post-commit cancel returns consistent applied:true, pendingReload:false, reloadSkippedByCancel:true", async ({
	onTestFinished,
}) => {
	const { agentDir, cwdA } = await makeSandbox(onTestFinished, "drone-r4-b1-");
	const { installId } = await installPack(agentDir, "literature", true, "1".repeat(40));
	const [nextSha, cachePath] = ["f".repeat(40), resolveUpstreamCachePath(agentDir)];
	await mkdir(join(cachePath, ".."), { recursive: true });
	const key = makeUpstreamKey("google-deepmind", "science-skills", "main");
	await writeFile(
		cachePath,
		JSON.stringify({ schemaVersion: 1, entries: { [key]: { latestCommitSha: nextSha } } }),
	);
	const receipts: ResourceProposalReceiptEvent[] = [];
	onTestFinished(subscribeResourceProposalReceipt((ev) => receipts.push(ev)));
	const [gate, ac, bus] = [
		makeAutoApprovals("sess-b1", "update_now", onTestFinished),
		new AbortController(),
		createEventBus(),
	];
	const reloadMcp = vi.fn(async () => ({ reloaded: 1, deferred: 0, failed: [], matchedSessions: 1 }));
	const grantService = {
		listGrants: () => {
			ac.abort();
			return { grants: [] };
		},
	} as unknown as GrantService;
	onTestFinished(
		attachCapabilityAcquireBridge(
			bus as unknown as EventBus,
			{ id: "sess-b1", cwd: cwdA, projectTrusted: true },
			{
				agentDir,
				defaultCwd: cwdA,
				projectTrusted: () => true,
				confirm: (t, m, meta) => gate.confirm(t, m, meta),
				reloadMcpSessions: reloadMcp,
				grantService,
				sciencePackFetcher: async (id, sourceUrl) => ({
					sourceUrl,
					subdirPath: `skills/${id}`,
					skippedUnsupported: [],
					files: makeSkillFiles([id]).map((f) => ({ ...f, relativePath: "SKILL.md", isText: true })),
					commitSha: nextSha,
					hasScripts: false,
					license: "Apache-2.0",
				}),
			},
		),
	);
	const res = await makeCapabilityAcquireTool(bus, () => []).execute(
		"tc-b1",
		{
			action: "propose",
			proposalType: "update_upstream",
			targetId: `update:${installId}`,
			reason: "Upgrade",
		} as never,
		ac.signal,
		undefined as never,
		{ cwd: cwdA, isProjectTrusted: () => true } as never,
	);
	const expected = { applied: true, reloaded: false, pendingReload: false, reloadSkippedByCancel: true };
	expect(res.details).toMatchObject(expected);
	expect(receipts).toHaveLength(1);
	expect(receipts[0]?.receipt).toMatchObject(expected);
	expect(reloadMcp).not.toHaveBeenCalled();
});

it("R3-B2: approved mutation throwing I/O error emits exactly one sanitized failure receipt", async ({
	onTestFinished,
}) => {
	const { agentDir, cwdA } = await makeSandbox(onTestFinished, "drone-r4-b2-");
	const receipts: ResourceProposalReceiptEvent[] = [];
	onTestFinished(subscribeResourceProposalReceipt((ev) => receipts.push(ev)));
	const gate = makeAutoApprovals("sess-b2", "install_global", onTestFinished);
	await expect(
		executeResourceProposal(
			{ proposalType: "install_missing", targetId: "pack:builtin:compute", reason: "I/O error test" },
			{
				agentDir,
				cwd: cwdA,
				sessionId: "sess-b2",
				projectTrusted: true,
				nshCtx: makeNshCtx(agentDir, cwdA),
				confirm: (t, m, meta) => gate.confirm(t, m, meta),
				sciencePackFetcher: async () => {
					throw new Error("EACCES /Users/alice/.pi/secret Bearer sk-ant-secret12345678901234");
				},
			},
			createResourceProposalSessionState(),
		),
	).rejects.toThrow(/EACCES/u);
	expect(receipts).toHaveLength(1);
	expect(receipts[0]?.receipt).toMatchObject({
		applied: false,
		reloaded: false,
		pendingReload: false,
		errorCode: "APPLY_FAILED",
	});
	expect(receipts[0]?.receipt.message).not.toContain("Users/alice");
	expect(receipts[0]?.receipt.message).not.toContain("sk-ant-secret");
});

it("P2-3 & P2-2: preload bridge returns false without window.nsh.postMessage for Blob fallback, and 1MiB SKILL.md limit fails closed", async ({
	onTestFinished,
}) => {
	const { root } = await makeSandbox(onTestFinished, "drone-r4-p2-");
	const preloadJs = renderPreloadScript("ds-1", buildSidecarThemeTokens("warm-alabaster"));
	const runWithPreload = (withNsh: boolean) => {
		const [nativeMsgs, fetched]: [unknown[], string[]] = [[], []];
		const noop = () => undefined;
		const sandbox = {
			window: {
				location: { origin: "http://127.0.0.1:9999" },
				addEventListener: noop,
				dispatchEvent: () => true,
				...(withNsh ? { nsh: { postMessage: (m: string) => nativeMsgs.push(m) } } : {}),
			},
			INSTANCE_ID: "ds-1",
			conflictMsg: "",
			renderBanner: noop,
			document: {
				documentElement: { style: { setProperty: noop } },
				createElement: () => ({ click: noop, remove: noop }),
				body: { appendChild: noop },
			},
			fetch: (u: string) => {
				fetched.push(u);
				return Promise.resolve({ ok: true, blob: async () => new Blob([]) });
			},
			URL: { createObjectURL: () => "blob:1", revokeObjectURL: noop },
			setTimeout: () => 0,
		};
		vm.runInNewContext(`${preloadJs}\n${DATASET_UI_HELPERS_JS}\ndownloadXlsx();`, sandbox);
		return { nativeCount: nativeMsgs.length, blobCount: fetched.length };
	};
	expect(runWithPreload(false)).toEqual({ nativeCount: 0, blobCount: 1 });
	expect(runWithPreload(true)).toEqual({ nativeCount: 1, blobCount: 0 });
	const [agDir, pluginDir] = [join(root, "ag-p22"), join(root, "ag-p22", "big-skill-plugin")];
	await mkdir(join(pluginDir, "skills", "big"), { recursive: true });
	await writeFile(
		join(pluginDir, "plugin.json"),
		JSON.stringify({ name: "big-skill-plugin", version: "1.0.0" }),
	);
	await writeFile(join(pluginDir, "skills", "big", "SKILL.md"), "A".repeat(600 * 1024));
	expect(resolveLocalAgProposalTargetSync(agDir, "big-skill-plugin")?.effectiveConfigDigest).toMatch(
		/^[0-9a-f]{32}$/u,
	);
	await writeFile(join(pluginDir, "skills", "big", "SKILL.md"), "B".repeat(1024 * 1024 + 1));
	expect(resolveLocalAgProposalTargetSync(agDir, "big-skill-plugin")).toBeNull();
});
