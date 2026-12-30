import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import type { ResourceProposalReceiptEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import { expect, it, vi } from "vitest";
import { subscribeResourceProposalReceipt } from "../extensions/host-ui-event-bridges";
import { createRedundancyHandlers } from "../nsh-host/handlers/skills-redundancy-handlers";
import type { NshHostContext } from "../nsh-host/types";
import { ApprovalService } from "../services/approvals";
import { buildSidecarThemeTokens, renderPreloadScript } from "../sidecars/preload-bridge";
import { DATASET_UI_HELPERS_JS } from "../sidecars/viewers/viewer-dataset-ui";
import { buildBuiltinPackManifest } from "./command-index";
import { computePreviewDigest, PluginInstallTransactionManager } from "./install-transaction";
import { archiveRedundant, restoreArchive } from "./redundancy-archive";
import { moveDir } from "./redundancy-archive-fs";
import { auditRedundancy } from "./redundancy-auditor";
import { resolveLocalAgProposalTargetSync } from "./resource-proposal-binding";
import { createResourceProposalSessionState, executeResourceProposal } from "./resource-proposal-engine";
import { sanitizeReceiptErrorText } from "./resource-proposal-receipt";
import { getSciencePack } from "./science-packs";
import { validateSourceTreeEntries } from "./source-tree";

const LEAF_REL = "research-packs/bioskills/clinvar-lookup";
const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

async function trySymlinkFile(target: string, dest: string): Promise<boolean> {
	try {
		await symlink(target, dest);
		return true;
	} catch (err) {
		if (process.platform === "win32" && (err as NodeJS.ErrnoException)?.code === "EPERM") return false;
		throw err;
	}
}

async function makeSandbox(onTestFinished: (fn: () => Promise<void> | void) => void, prefix: string) {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const [agentDir, cwdA] = [join(root, "agent"), join(root, "proj-a")];
	await Promise.all([mkdir(join(agentDir, "skills"), { recursive: true }), mkdir(cwdA, { recursive: true })]);
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	return { root, agentDir, cwdA };
}

async function seedManagedLeaf(agentDir: string) {
	const dir = join(agentDir, "skills", LEAF_REL);
	await mkdir(dir, { recursive: true });
	const md = "# Managed ClinVar\n";
	await writeFile(join(dir, "SKILL.md"), md);
	await writeFile(
		join(dir, ".drone-source.json"),
		JSON.stringify({
			version: 1,
			sourceUrl: "https://example.org",
			files: [{ path: "SKILL.md", sha256: sha256(md) }],
		}),
	);
}

async function installGenomics(agentDir: string) {
	const pack = getSciencePack("genomics");
	if (!pack) throw new Error("missing genomics pack");
	const manifest = buildBuiltinPackManifest(pack);
	const files = validateSourceTreeEntries(
		manifest.skills.map((s) => ({
			relativePath: `skills/${s.id}/SKILL.md`,
			content: Buffer.from(`---\nname: ${s.id}\n---\n# ${s.id}\n`),
		})),
	);
	const tx = new PluginInstallTransactionManager(agentDir);
	const res = await tx.install({
		manifest,
		files,
		scope: "global",
		expectedPreviewDigest: computePreviewDigest({ manifest, files, scope: "global" }),
	});
	return { tx, installId: res.record.installId };
}

it("R3-C1 adversarial: rejects whitespace-only/oversized/dangling SKILL.md and normalizes cwd against disabledProjects", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwdA } = await makeSandbox(onTestFinished, "drone-r4-adv-c1-");
	await seedManagedLeaf(agentDir);
	const { tx, installId } = await installGenomics(agentDir);
	const mdPath = join(agentDir, "skills", "clinvar_database", "SKILL.md");

	// Whitespace-only replacement SKILL.md must NOT authorize archiving
	await writeFile(mdPath, "   \n\t\r\n  ");
	expect(auditRedundancy(agentDir).archivableItems).toHaveLength(0);

	// Oversized (> 1 MiB) replacement SKILL.md must NOT authorize archiving
	await writeFile(mdPath, "X".repeat(1024 * 1024 + 1));
	expect(auditRedundancy(agentDir).archivableItems).toHaveLength(0);

	// Dangling SKILL.md symlink must NOT authorize archiving (Win32 EPERM-safe)
	await rm(mdPath, { force: true });
	if (await trySymlinkFile(join(root, "does-not-exist.md"), mdPath)) {
		expect(auditRedundancy(agentDir).archivableItems).toHaveLength(0);
		await rm(mdPath, { force: true });
	}

	// Restore valid replacement, then disable genomics for cwdA and query with unnormalized/realpath cwd variants
	await writeFile(mdPath, "---\nname: clinvar_database\n---\n# Real\n");
	await tx.toggle({ installId, enabled: false, cwd: cwdA });
	const trailingSlashCwd = `${cwdA}/`;
	const dotSegmentCwd = join(cwdA, ".", "nested", "..");
	const realCwd = (realpathSync.native ?? realpathSync)(cwdA);
	expect(auditRedundancy(agentDir, { cwd: trailingSlashCwd }).archivableItems).toHaveLength(0);
	expect(auditRedundancy(agentDir, { cwd: dotSegmentCwd }).archivableItems).toHaveLength(0);
	expect(auditRedundancy(agentDir, { cwd: realCwd }).archivableItems).toHaveLength(0);
	await expect(
		archiveRedundant(agentDir, [`skill:${LEAF_REL}`], { cwd: trailingSlashCwd }),
	).rejects.toMatchObject({ code: "PROTECTED_ITEM" });
});

it("R3-C2 adversarial: empty subdir & forged pack metadata block whole-pack archive, and PARTIAL_RESTORE sanitizes cleanupError", async ({
	onTestFinished,
}) => {
	const { agentDir, cwdA } = await makeSandbox(onTestFinished, "drone-r4-adv-c2-");
	await installGenomics(agentDir);
	await seedManagedLeaf(agentDir);
	const packRoot = join(agentDir, "skills", "research-packs", "bioskills");

	// Empty user subdirectory inside pack blocks whole-pack archiving while keeping verified leaf archivable
	const emptyUserDir = join(packRoot, "my-empty-lab-notes");
	await mkdir(emptyUserDir, { recursive: true });
	const rEmpty = auditRedundancy(agentDir);
	expect(rEmpty.protectedItems.some((i) => i.relativePath === "research-packs/bioskills")).toBe(true);
	expect(rEmpty.archivableItems.some((i) => i.relativePath === LEAF_REL)).toBe(true);
	await rm(emptyUserDir, { recursive: true, force: true });

	// Invalid .drone-pack.json at pack root blocks whole-pack archiving
	await writeFile(join(packRoot, ".drone-pack.json"), "not valid json");
	expect(
		auditRedundancy(agentDir).protectedItems.some((i) => i.relativePath === "research-packs/bioskills"),
	).toBe(true);
	await rm(join(packRoot, ".drone-pack.json"), { force: true });

	// Direct restoreArchive PARTIAL_RESTORE must redact host paths and tokens in cleanupError
	const arch = await archiveRedundant(agentDir, [`skill:${LEAF_REL}`]);
	const partial = await restoreArchive(agentDir, arch.archiveId, undefined, {
		moveDirImpl: async (src, dest, onCommitted, onVerified) => {
			await moveDir(src, dest, onCommitted, onVerified);
			return {
				crossDevicePartialCleanupError: new Error(
					"EACCES /Users/alice/secret Bearer sk-ant-secret12345678901234",
				),
			};
		},
	});
	expect(partial.status).toBe("partial_restore");
	expect(partial.errorCode).toBe("PARTIAL_RESTORE");
	expect(partial.cleanupError).toBeTruthy();
	expect(partial.cleanupError).not.toContain("Users/alice");
	expect(partial.cleanupError).not.toContain("sk-ant-secret");

	// RESTORE_NAME_CONFLICT via RPC handler must not call reload and must not leak absolute paths
	const arch2 = await archiveRedundant(agentDir, [`skill:${LEAF_REL}`]);
	await mkdir(join(agentDir, "skills", LEAF_REL), { recursive: true });
	const reloadMcp = vi.fn(async () => ({ reloaded: 1, deferred: 0, matchedSessions: 1, failed: [] }));
	const handlers = createRedundancyHandlers({
		agentDir,
		defaultCwd: cwdA,
		workspaceRoots: new Set([cwdA]),
		emitEvent: () => undefined,
		backend: {
			sessions: { reloadMcpSessions: reloadMcp } as unknown as NonNullable<
				NshHostContext["backend"]["sessions"]
			>,
		},
	});
	await expect(handlers["skills.restoreArchive"]?.({ archiveId: arch2.archiveId })).rejects.toMatchObject({
		code: "RESTORE_NAME_CONFLICT",
		conflictPaths: [LEAF_REL],
	});
	expect(reloadMcp).not.toHaveBeenCalled();
});

it("R3-B2 adversarial: throwing onReceipt still publishes sanitized failure receipt exactly once", async ({
	onTestFinished,
}) => {
	const { agentDir, cwdA } = await makeSandbox(onTestFinished, "drone-r4-adv-b2-");
	const receipts: ResourceProposalReceiptEvent[] = [];
	onTestFinished(subscribeResourceProposalReceipt((ev) => receipts.push(ev)));
	const approvals = new ApprovalService();
	const gate = approvals.createGate();
	gate.bindSession("sess-adv-b2");
	approvals.register("sess-adv-b2", gate);
	const off = approvals.onRequest((r) => approvals.respondContextual(r.id, { optionId: "install_global" }));
	onTestFinished(() => {
		off();
		approvals.dispose();
	});

	await expect(
		executeResourceProposal(
			{ proposalType: "install_missing", targetId: "pack:builtin:compute", reason: "Error receipt test" },
			{
				agentDir,
				cwd: cwdA,
				sessionId: "sess-adv-b2",
				projectTrusted: true,
				nshCtx: {
					agentDir,
					defaultCwd: cwdA,
					workspaceRoots: new Set([cwdA]),
					emitEvent: () => undefined,
					backend: {
						projectTrust: { read: () => ({ trusted: true }) } as unknown as NonNullable<
							NshHostContext["backend"]["projectTrust"]
						>,
					},
				},
				confirm: (t, m, meta) => gate.confirm(t, m, meta),
				onReceipt: () => {
					throw new Error("observer exploded");
				},
				sciencePackFetcher: async () => {
					throw new Error("EIO C:\\Users\\bob\\vault Bearer sk-ant-secret12345678901234");
				},
			},
			createResourceProposalSessionState(),
		),
	).rejects.toThrow();

	expect(receipts).toHaveLength(1);
	expect(receipts[0]?.receipt).toMatchObject({ applied: false, errorCode: "APPLY_FAILED" });
	expect(receipts[0]?.receipt.message).not.toContain("Users\\bob");
	expect(receipts[0]?.receipt.message).not.toContain("sk-ant-secret");
});

it("P2-3 & P2-2 adversarial: postToHost failure/throw falls back to Blob export, and exact 1MiB vs +1 & non-regular SKILL.md fail closed", async ({
	onTestFinished,
}) => {
	const { root } = await makeSandbox(onTestFinished, "drone-r4-adv-p2-");
	const preloadJs = renderPreloadScript("ds-adv", buildSidecarThemeTokens("warm-alabaster"));
	const runCase = (postMessage: ((m: string) => unknown) | undefined) => {
		const fetched: string[] = [];
		const sandbox = {
			window: {
				location: { origin: "http://127.0.0.1:9999" },
				addEventListener: () => undefined,
				dispatchEvent: () => true,
				...(postMessage ? { nsh: { postMessage } } : {}),
			},
			INSTANCE_ID: "ds-adv",
			conflictMsg: "",
			renderBanner: () => undefined,
			document: {
				documentElement: { style: { setProperty: () => undefined } },
				createElement: () => ({ click: () => undefined, remove: () => undefined }),
				body: { appendChild: () => undefined },
			},
			fetch: (u: string) => {
				fetched.push(u);
				return Promise.resolve({ ok: true, blob: async () => new Blob([]) });
			},
			URL: { createObjectURL: () => "blob:1", revokeObjectURL: () => undefined },
			setTimeout: () => 0,
		};
		vm.runInNewContext(`${preloadJs}\n${DATASET_UI_HELPERS_JS}\ndownloadXlsx();`, sandbox);
		return fetched;
	};
	expect(
		runCase(() => {
			throw new Error("bridge detached");
		}),
	).toEqual(["/api/export.xlsx"]);
	expect(runCase(() => false)).toEqual(["/api/export.xlsx"]);
	expect(runCase(() => undefined)).toEqual([]);

	const agDir = join(root, "ag-exact");
	const pluginDir = join(agDir, "edge-plugin");
	const mdPath = join(pluginDir, "skills", "s1", "SKILL.md");
	await mkdir(join(pluginDir, "skills", "s1"), { recursive: true });
	await writeFile(join(pluginDir, "plugin.json"), JSON.stringify({ name: "edge-plugin", version: "1.0.0" }));

	// Exact 1 MiB (1,048,576 bytes) must succeed
	await writeFile(mdPath, Buffer.alloc(1024 * 1024, 0x41));
	expect(resolveLocalAgProposalTargetSync(agDir, "edge-plugin")?.effectiveConfigDigest).toMatch(
		/^[0-9a-f]{32}$/u,
	);
	// 1 MiB + 1 byte must fail closed to null
	await writeFile(mdPath, Buffer.alloc(1024 * 1024 + 1, 0x42));
	expect(resolveLocalAgProposalTargetSync(agDir, "edge-plugin")).toBeNull();
	// Non-regular file (directory named SKILL.md) must fail closed to null
	await rm(mdPath, { force: true });
	await mkdir(mdPath, { recursive: true });
	expect(resolveLocalAgProposalTargetSync(agDir, "edge-plugin")).toBeNull();
});

it("R3-C2 adversarial: rejects BiDi/C1 control chars in restore paths and never falls back to raw origRel", async ({
	onTestFinished,
}) => {
	const { agentDir } = await makeSandbox(onTestFinished, "drone-r4-adv-bidi-");
	const archiveId = "dedup-20261230-083000";
	const archiveDir = join(agentDir, "drone", "archive", archiveId);
	await mkdir(archiveDir, { recursive: true });
	await writeFile(
		join(archiveDir, "manifest.json"),
		JSON.stringify({
			schemaVersion: 1,
			archiveId,
			createdAt: new Date().toISOString(),
			entries: [
				{
					id: "skill:bidi-test",
					classification: "duplicate_capability",
					originalPath: join(agentDir, "skills", "bidi-test"),
					archivedRelativePath: "items/\u202E\u0085",
					sha256: "a".repeat(64),
					sizeBytes: 10,
					timestamp: new Date().toISOString(),
					reason: { zh: "x", en: "x" },
				},
			],
		}),
	);
	await expect(restoreArchive(agentDir, archiveId)).rejects.toMatchObject({ code: "INVALID_PATH" });
	expect(sanitizeReceiptErrorText("\u202E\u0085") || "[path]").toBe("[path]");
});
