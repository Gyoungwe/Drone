import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { makeCapabilityAcquireTool } from "@gyoungwe/drone-harness";
import { expect, it, vi } from "vitest";
import { attachCapabilityAcquireBridge } from "../extensions/capability-acquire-bridge";
import type { EventBus } from "../extensions/host-events";
import { mapPermissionRequest } from "../nsh-host/events-bridge-dispatch";
import { sanitizePermissionValue } from "../nsh-host/events-bridge-proposal-risk";
import { skillSettings } from "../nsh-host/handlers/skills";
import type { NshHostContext } from "../nsh-host/types";
import { createEventBus } from "../session-engine/sdk";
import { DATASET_UI_HELPERS_JS } from "../sidecars/viewers/viewer-dataset-ui";
import { buildBuiltinPackManifest } from "./command-index";
import { computePreviewDigest, PluginInstallTransactionManager } from "./install-transaction";
import { archiveRedundant } from "./redundancy-archive";
import { PluginRegistryStore } from "./registry";
import { applyApprovedResourceProposal, sanitizeReceiptErrorText } from "./resource-proposal-apply";
import { buildPackContext } from "./resource-proposal-contexts";
import { resolveTrustedProposalTarget } from "./resource-proposal-engine";
import { BUNDLED_SCIENCE_ARCHIVE_SHA256 } from "./science-bundled-source";
import { materializeBuiltinPackFiles, resolveScienceCacheDir } from "./science-fetch";
import { getSciencePack } from "./science-packs";
import { validateSourceTreeEntries } from "./source-tree";

async function makeSandbox(onTestFinished: (fn: () => Promise<void> | void) => void, prefix: string) {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const agentDir = join(root, "agent");
	const cwd = join(root, "proj");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	return { root, agentDir, cwd };
}

function makeNshCtx(agentDir: string, cwd: string): NshHostContext {
	return {
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		emitEvent: () => undefined,
		backend: {
			projectTrust: { read: () => ({ trusted: true }) } as unknown as NonNullable<
				NshHostContext["backend"]["projectTrust"]
			>,
		},
	};
}

function makeMockDomElement() {
	return {
		textContent: "",
		innerHTML: "",
		className: "",
		style: {},
		dataset: {},
		hidden: false,
		disabled: false,
		value: "",
		classList: { toggle: () => undefined, add: () => undefined, remove: () => undefined },
		addEventListener: () => undefined,
		appendChild: () => undefined,
		querySelectorAll: () => [],
		setAttribute: () => undefined,
		click: () => undefined,
		remove: () => undefined,
	};
}

it("R2-P0-D: unified ResourceSourceOrigin distinguishes drone_bundled, cached_upstream, mixed, and local_ag", async ({
	onTestFinished,
}) => {
	const { root, agentDir } = await makeSandbox(onTestFinished, "drone-r3-p0d-");
	const emptyAg = join(root, "empty-ag");
	await mkdir(emptyAg, { recursive: true });
	const computePack = getSciencePack("compute");
	if (!computePack) throw new Error("missing compute pack");

	const bundledRes = await materializeBuiltinPackFiles(agentDir, computePack, {
		localPluginRoots: [emptyAg],
	});
	expect(bundledRes.sourceOrigin).toBe("drone_bundled");
	expect(bundledRes.bundleSha256).toBe(BUNDLED_SCIENCE_ARCHIVE_SHA256);

	const cacheDir = resolveScienceCacheDir(agentDir);
	for (const sid of computePack.skills) {
		await writeFile(join(cacheDir, "skills", sid, "SKILL.md"), `---\nname: ${sid}\n---\n# Upstream ${sid}\n`);
	}
	expect(
		(await materializeBuiltinPackFiles(agentDir, computePack, { localPluginRoots: [emptyAg] })).sourceOrigin,
	).toBe("cached_upstream");
	expect(
		buildPackContext(
			computePack,
			"install_missing",
			{ uv: true, uvx: true, npx: true },
			{ agentDir, localPluginRoots: [emptyAg] },
		).sourceOrigin,
	).toBe("cached_upstream");

	const firstSkill = computePack.skills[0];
	if (!firstSkill) throw new Error("missing compute skill");
	await rm(join(cacheDir, "skills", firstSkill), { recursive: true, force: true });
	expect(
		(await materializeBuiltinPackFiles(agentDir, computePack, { localPluginRoots: [emptyAg] })).sourceOrigin,
	).toBe("mixed");

	const localAgentDir = join(root, "agent-local-ag");
	const localAgRoot = join(root, "fake-ag-plugin");
	for (const sid of computePack.skills) {
		const dir = join(localAgRoot, "skills", sid);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "SKILL.md"), `---\nname: ${sid}\n---\n# Local AG ${sid}\n`);
	}
	expect(
		(await materializeBuiltinPackFiles(localAgentDir, computePack, { localPluginRoots: [localAgRoot] }))
			.sourceOrigin,
	).toBe("local_ag");
});

it("P2-1: BiDi, zero-width, and own __proto__ keys force fail-closed high risk in mapPermissionRequest", () => {
	const bidiEv = mapPermissionRequest({
		id: "req-bidi",
		sessionId: "s1",
		kind: "other",
		title: "Install \u202Epack",
		message: "ok",
		scenario: "resource_proposal",
		resourceProposalContext: { proposalType: "install_missing", targetId: "pack:builtin:compute" },
	});
	expect(bidiEv.risk).toBe("high");

	const zwEv = mapPermissionRequest({
		id: "req-zw",
		sessionId: "s1",
		kind: "other",
		title: "Install pack",
		message: "ok",
		scenario: "resource_proposal",
		resourceProposalContext: { proposalType: "install_missing", targetId: "pack:\u200Bbuiltin:compute" },
	});
	expect(zwEv.risk).toBe("high");

	const protoCtx = JSON.parse(
		'{"proposalType":"install_missing","targetId":"pack:builtin:compute","__proto__":{"polluted":true}}',
	);
	const protoEv = mapPermissionRequest({
		id: "req-proto",
		sessionId: "s1",
		kind: "other",
		title: "Install pack",
		message: "ok",
		scenario: "resource_proposal",
		resourceProposalContext: protoCtx,
	});
	expect(protoEv.risk).toBe("high");
});

it("P2-2: modifying a local_ag sub-skill SKILL.md after preview triggers APPROVAL_BINDING_DRIFT", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwd } = await makeSandbox(onTestFinished, "drone-r3-p22-");
	const agDir = join(root, "ag-plugins");
	const pluginDir = join(agDir, "colab-monitor");
	await mkdir(join(pluginDir, "skills", "colab"), { recursive: true });
	await writeFile(
		join(pluginDir, "plugin.json"),
		JSON.stringify({ name: "colab-monitor", version: "1.0.0" }),
	);
	await writeFile(join(pluginDir, "skills", "colab", "SKILL.md"), "# Original SKILL\n");

	const agTarget = resolveTrustedProposalTarget(agentDir, cwd, "install_missing", "local_ag:colab-monitor", {
		projectTrusted: true,
		localAgPluginsDir: agDir,
	});
	expect(agTarget.ok).toBe(true);
	if (!agTarget.ok) return;
	expect(agTarget.target.context.sourceOrigin).toBe("local_ag");

	await writeFile(join(pluginDir, "skills", "colab", "SKILL.md"), "# Tampered after preview!\n");
	const driftRes = await applyApprovedResourceProposal(agTarget.target, "resource_install_global", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(agentDir, cwd),
		localAgPluginsDir: agDir,
	});
	expect(driftRes).toMatchObject({
		applied: false,
		error: "APPROVAL_BINDING_DRIFT",
		requiresRePreview: true,
	});
});

it("P2-3: viewer-dataset-ui skips in-page Blob download when host bridge exists and falls back when absent", () => {
	expect(DATASET_UI_HELPERS_JS).toContain("sidecar:export_xlsx");
	const runExport = (withBridge: boolean) => {
		const posted: unknown[] = [];
		const fetched: string[] = [];
		const sandbox = {
			INSTANCE_ID: "ds-inst-1",
			conflictMsg: "",
			renderBanner: () => undefined,
			window: withBridge
				? {
						__droneSidecarBridge: {
							postToHost: (msg: unknown) => {
								posted.push(msg);
								return true;
							},
						},
					}
				: {},
			document: {
				getElementById: () => makeMockDomElement(),
				createElement: () => makeMockDomElement(),
				body: { appendChild: () => undefined },
			},
			fetch: (url: string) => {
				fetched.push(url);
				return Promise.resolve({ ok: true, blob: async () => new Blob([]) });
			},
			URL: { createObjectURL: () => "blob:1", revokeObjectURL: () => undefined },
			setTimeout: () => 0,
		};
		vm.runInNewContext(`${DATASET_UI_HELPERS_JS}\nthis.__testDownloadXlsx = downloadXlsx;`, sandbox);
		(sandbox as unknown as { __testDownloadXlsx: () => void }).__testDownloadXlsx();
		return { posted, fetched };
	};
	expect(runExport(true)).toEqual({
		posted: [{ type: "sidecar:export_xlsx", instanceId: "ds-inst-1" }],
		fetched: [],
	});
	expect(runExport(false)).toEqual({ posted: [], fetched: ["/api/export.xlsx"] });
});

it("P2-4: aborting capability_acquire propose returns structured CANCELLED instead of throwing", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeSandbox(onTestFinished, "drone-r3-p24-");
	const bus = createEventBus();
	const detach = attachCapabilityAcquireBridge(
		bus as unknown as EventBus,
		{ id: "sess-cancel", cwd, projectTrusted: true },
		{
			agentDir,
			defaultCwd: cwd,
			projectTrusted: () => true,
			confirm: () => new Promise<boolean>(() => undefined),
		},
	);
	onTestFinished(detach);
	const tool = makeCapabilityAcquireTool(bus, () => []);
	const ac = new AbortController();
	const pending = tool.execute(
		"tc-cancel",
		{
			action: "propose",
			proposalType: "install_missing",
			targetId: "pack:builtin:genomics",
			reason: "Test abort",
		} as never,
		ac.signal,
		undefined as never,
		{ cwd, isProjectTrusted: () => true } as never,
	);
	ac.abort();
	const cancelOut = await pending;
	expect(cancelOut.details).toMatchObject({ applied: false, cancelled: true, errorCode: "CANCELLED" });
	expect(new PluginRegistryStore(agentDir).read().plugins).toHaveLength(0);
});

it("Security review P2-1 + R2-P0-B: strips __pro\\u200Bto__ keys and redacts ANSI/NUL/Win-slash in reloadReceipt.failed", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeSandbox(onTestFinished, "drone-r3-secfix1-");
	const sneaky = JSON.parse(
		'{"nested":{"__pro\\u200Bto__":{"polluted":true},"con\\u200Bstructor":"bad","ok\\u202E":"val"}}',
	);
	const cleaned = sanitizePermissionValue(sneaky) as { nested: Record<string, unknown> };
	expect(Object.getPrototypeOf(cleaned.nested)).toBe(Object.prototype);
	expect(Object.hasOwn(cleaned.nested, "__proto__")).toBe(false);
	expect(Object.hasOwn(cleaned.nested, "constructor")).toBe(false);
	expect((cleaned.nested as { polluted?: boolean }).polluted).toBeUndefined();
	expect(cleaned.nested.ok).toBe("val");

	const dirtyErr =
		"\x1b[31mFAIL\x1b[0m\x00\u202E /Users/alice/a C:\\Users\\alice\\b C:/Users/alice/c Bearer sk-ant-secret12345678901234";
	const cleanErr = sanitizeReceiptErrorText(dirtyErr);
	for (const forbidden of ["\x1b", "\x00", "\u202E", "Users/alice", "Users\\alice", "sk-ant-secret"]) {
		expect(cleanErr.includes(forbidden)).toBe(false);
	}
	expect(cleanErr).toContain("[path]");
	expect(cleanErr).toContain("[redacted]");

	const emptyAg = join(agentDir, "empty-ag");
	await mkdir(emptyAg, { recursive: true });
	const packTarget = resolveTrustedProposalTarget(agentDir, cwd, "install_missing", "pack:builtin:compute", {
		projectTrusted: true,
	});
	expect(packTarget.ok).toBe(true);
	if (!packTarget.ok) return;
	const applied = await applyApprovedResourceProposal(packTarget.target, "resource_install_global", {
		agentDir,
		cwd,
		projectTrusted: true,
		nshCtx: makeNshCtx(agentDir, cwd),
		reloadMcpSessions: vi.fn(async () => ({
			reloaded: 0,
			deferred: 0,
			matchedSessions: 1,
			failed: [{ sessionId: "s1\x00", error: dirtyErr }],
		})),
		localPluginRoots: [emptyAg],
	});
	expect(applied.applied).toBe(true);
	if (applied.applied) {
		const fErr = applied.mcpReloadReceipt?.failed[0]?.error ?? "";
		expect(fErr.includes("\x1b") || fErr.includes("\x00") || fErr.includes("sk-ant-secret")).toBe(false);
		expect(fErr.includes("Users/alice") || fErr.includes("Users\\alice")).toBe(false);
		expect((applied.reloadError ?? "").includes("sk-ant-secret")).toBe(false);
	}
});

it("Security review R2-P0-C: cwd-scoped archiveRedundant blocks archiving when global pack is disabled in cwd and sanitizes reloadReceipt", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd } = await makeSandbox(onTestFinished, "drone-r3-secfix2-");
	const genPack = getSciencePack("genomics");
	if (!genPack) throw new Error("missing genomics pack");
	const tx = new PluginInstallTransactionManager(agentDir);
	const manifest = buildBuiltinPackManifest(genPack);
	const files = validateSourceTreeEntries(
		manifest.skills.map((s) => ({
			relativePath: `skills/${s.id}/SKILL.md`,
			content: Buffer.from(`---\nname: ${s.id}\n---\n# ${s.id}\n`),
		})),
	);
	const inst = await tx.install({
		manifest,
		files,
		scope: "global",
		expectedPreviewDigest: computePreviewDigest({ manifest, files, scope: "global" }),
	});
	const leafDir = join(agentDir, "skills", "research-packs/bioskills/clinvar-lookup");
	await mkdir(leafDir, { recursive: true });
	const md = "# Managed\n";
	await writeFile(join(leafDir, "SKILL.md"), md);
	await writeFile(
		join(leafDir, ".drone-source.json"),
		JSON.stringify({
			version: 1,
			sourceUrl: "https://example.org",
			files: [{ path: "SKILL.md", sha256: createHash("sha256").update(md).digest("hex") }],
		}),
	);
	await tx.toggle({ installId: inst.record.installId, enabled: false, cwd });
	await expect(
		archiveRedundant(agentDir, ["skill:research-packs/bioskills/clinvar-lookup"], { cwd }),
	).rejects.toMatchObject({ code: "PROTECTED_ITEM" });
	const dirtyErr = "\x1b[31mERR\x1b[0m\x00 C:/Users/bob/k.txt Bearer sk-ant-secret12345678901234";
	const handlers = skillSettings({
		...makeNshCtx(agentDir, cwd),
		backend: {
			...makeNshCtx(agentDir, cwd).backend,
			sessions: {
				reloadMcpSessions: async () => ({
					reloaded: 0,
					deferred: 0,
					failed: [{ sessionId: "s2", error: dirtyErr }],
				}),
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
		},
	});
	await expect(
		handlers["skills.archiveRedundant"]?.({
			itemIds: ["skill:research-packs/bioskills/clinvar-lookup"],
			cwd,
		}),
	).rejects.toMatchObject({ code: "PROTECTED_ITEM" });

	await tx.toggle({ installId: inst.record.installId, enabled: true, cwd });
	const okArch = (await handlers["skills.archiveRedundant"]?.({
		itemIds: ["skill:research-packs/bioskills/clinvar-lookup"],
		cwd,
	})) as { reloadReceipt?: { failed: Array<{ error: string }> }; reloadError?: string };
	const fErr = okArch.reloadReceipt?.failed[0]?.error ?? "";
	expect(fErr.includes("\x1b") || fErr.includes("\x00") || fErr.includes("Users/bob")).toBe(false);
	expect(fErr.includes("sk-ant-secret") || (okArch.reloadError ?? "").includes("sk-ant-secret")).toBe(false);
});
