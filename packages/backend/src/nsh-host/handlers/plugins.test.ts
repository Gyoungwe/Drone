import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	AccountsConnectResult,
	DroneEvent,
	PluginDetailDto,
	PluginPreviewResult,
	PluginsCatalogResult,
	PluginsInstallResult,
	PluginsListResult,
	PluginsReadSkillDocResult,
	PluginsRemoveResult,
	PluginsSidecarStatusDto,
	PluginsToggleResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { expect, it } from "vitest";
import { getSciencePack, resolveScienceCacheDir } from "../../plugins";
import { isAllowedMobileRpc } from "../mobile-gateway/policy";
import { createNshRouter } from "../router";
import type { NshHostContext } from "../types";

async function makeCtx(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "drone-plugins-rpc-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	// Seed offline local cache for the builtin literature pack so CI never hits GitHub.
	const cacheDir = resolveScienceCacheDir(agentDir);
	for (const skillId of getSciencePack("literature")?.skills ?? []) {
		const skillDir = join(cacheDir, "skills", skillId);
		await mkdir(skillDir, { recursive: true });
		await writeFile(join(skillDir, "SKILL.md"), `---\nname: ${skillId}\n---\n# ${skillId}\n`);
	}
	const closeHooks: Array<() => void> = [];
	onTestFinished(async () => {
		for (const fn of closeHooks) fn();
		await rm(root, { recursive: true, force: true });
	});
	const events: DroneEvent[] = [];
	const ctx: NshHostContext = {
		backend: { projectTrust: { read: () => ({ trusted: true }) } as never },
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([root]),
		emitEvent: (ev) => events.push(ev),
		onClose: (cb) => closeHooks.push(cb),
	};
	return { root, agentDir, cwd, ctx, events };
}

it("serves plugins.catalog, preview, install, list, getDetail, toggle, and remove lifecycle", async ({
	onTestFinished,
}) => {
	const { cwd, ctx, events } = await makeCtx(onTestFinished);
	const router = createNshRouter(ctx);

	const catalog = (await router.invoke("plugins.catalog", [{ query: "PubMed" }])) as PluginsCatalogResult;
	expect(catalog.packs.map((p) => p.packId)).toEqual(["literature"]);

	const preview = (await router.invoke("plugins.preview", [{ source: "literature" }])) as PluginPreviewResult;
	expect(preview.pluginKey).toBe("builtin:literature");
	expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/u);

	await expect(
		router.invoke("plugins.install", [{ source: "literature", previewDigest: "deadbeef" }]),
	).rejects.toMatchObject({ code: "PREVIEW_DIGEST_MISMATCH" });

	const installed = (await router.invoke("plugins.install", [
		{ source: "literature", previewDigest: preview.previewDigest },
	])) as PluginsInstallResult;
	expect(installed.ok).toBe(true);
	expect(installed.pluginKey).toBe("builtin:literature");

	const listed = (await router.invoke("plugins.list", [{ cwd }])) as PluginsListResult;
	expect(listed.items).toHaveLength(1);
	expect(listed.summary).toEqual({ total: 1, ready: 1, disabled: 0, needsAttention: 0 });

	const detail = (await router.invoke("plugins.getDetail", [
		{ pluginKey: "builtin:literature", cwd },
	])) as PluginDetailDto;
	expect(detail.prompts).toHaveLength(3);
	expect(detail.skills).toHaveLength(9);
	expect(detail.views.map((v) => v.id)).toEqual(["citations"]);

	const toggled = (await router.invoke("plugins.toggle", [
		{ installId: installed.installId, enabled: false, cwd },
	])) as PluginsToggleResult;
	expect(toggled.ok).toBe(true);
	const listedAfterToggle = (await router.invoke("plugins.list", [{ cwd }])) as PluginsListResult;
	expect(listedAfterToggle.items[0]?.availability.enabledInProject).toBe(false);

	const removed = (await router.invoke("plugins.remove", [
		{ installId: installed.installId },
	])) as PluginsRemoveResult;
	expect(removed.ok).toBe(true);
	expect(events.filter((e) => e.type === "plugins.changed")).toHaveLength(3);
});

it("installs local plugin directory and serves plugins.readSkillDoc safely without path traversal", async ({
	onTestFinished,
}) => {
	const { root, ctx } = await makeCtx(onTestFinished);
	const localPkg = join(root, "my-plugin");
	await mkdir(join(localPkg, "skills", "custom_bio"), { recursive: true });
	await writeFile(join(localPkg, "plugin.json"), JSON.stringify({ name: "my-bio", version: "1.0.0" }));
	await writeFile(
		join(localPkg, "skills", "custom_bio", "SKILL.md"),
		"# Custom Bio\nDetailed instructions.\n",
	);

	const router = createNshRouter(ctx);
	const preview = (await router.invoke("plugins.preview", [{ source: localPkg }])) as PluginPreviewResult;
	const installed = (await router.invoke("plugins.install", [
		{ source: localPkg, previewDigest: preview.previewDigest },
	])) as PluginsInstallResult;

	const doc = (await router.invoke("plugins.readSkillDoc", [
		{ pluginKey: installed.pluginKey, skillId: "custom_bio" },
	])) as PluginsReadSkillDocResult;
	expect(doc.content).toContain("Detailed instructions.");
	expect(doc.truncated).toBe(false);

	await expect(
		router.invoke("plugins.readSkillDoc", [{ pluginKey: installed.pluginKey, skillId: "../etc/passwd" }]),
	).rejects.toMatchObject({ code: "INVALID_PATH" });
});

it("wires accounts, permissions, and sidecars end-to-end and keeps tickets out of status/events", async ({
	onTestFinished,
}) => {
	const { cwd, ctx, events } = await makeCtx(onTestFinished);
	const router = createNshRouter(ctx);

	const preview = (await router.invoke("plugins.preview", [{ source: "literature" }])) as PluginPreviewResult;
	await router.invoke("plugins.install", [{ source: "literature", previewDigest: preview.previewDigest }]);

	const connected = (await router.invoke("accounts.connect", [
		{
			provider: "ncbi",
			label: "Lab NCBI",
			method: "api_key",
			secret: "ncbi-test-secret-1234",
			consumerKind: "plugin",
			consumerId: "builtin:literature",
			projectCwd: cwd,
			scope: "project",
		},
	])) as AccountsConnectResult;
	expect(connected.ok).toBe(true);
	expect(connected.account.maskedHint).not.toContain("ncbi-test-secret-1234");

	const opened = (await router.invoke("plugins.openSidecar", [
		{ pluginKey: "builtin:literature", viewId: "citations", cwd },
	])) as PluginsSidecarStatusDto;
	expect(opened.state).toBe("running");
	expect(opened.bootstrapTicket).toMatch(/^[0-9a-f]{64}$/u);
	expect(opened.csrfToken).toMatch(/^[0-9a-f]{64}$/u);

	// Polling status and push events MUST NEVER expose bootstrapTicket or csrfToken
	const statuses = (await router.invoke("plugins.sidecarStatus", [
		{ instanceId: opened.instanceId },
	])) as readonly PluginsSidecarStatusDto[];
	expect(statuses).toHaveLength(1);
	expect(statuses[0]?.bootstrapTicket).toBeUndefined();
	expect(statuses[0]?.csrfToken).toBeUndefined();
	for (const ev of events.filter((e) => e.type === "sidecar.statusChanged")) {
		expect("bootstrapTicket" in ev).toBe(false);
		expect("csrfToken" in ev).toBe(false);
	}

	const detail = (await router.invoke("plugins.getDetail", [
		{ pluginKey: "builtin:literature", cwd },
	])) as PluginDetailDto;
	expect(detail.availability.accountStatus).toBe("ready");
	expect(detail.accounts.some((a) => a.accountId === connected.account.accountId)).toBe(true);
	expect(detail.grants.some((g) => g.provider === "ncbi" && g.status === "active")).toBe(true);
	expect(detail.permissionsMtimeMs).toBeTypeOf("number");
	expect(detail.views[0]).toMatchObject({ id: "citations", state: "running", panelKey: opened.panelKey });

	await router.invoke("plugins.stopSidecar", [{ instanceId: opened.instanceId }]);
});

it("keeps mobile gateway policy closed to plugin/account/sidecar mutations", () => {
	for (const method of [
		"accounts.list",
		"accounts.connect",
		"accounts.disconnectProvider",
		"plugins.install",
		"plugins.remove",
		"plugins.update",
		"plugins.clearPermissions",
		"plugins.revokePermission",
		"plugins.openSidecar",
	]) {
		expect(isAllowedMobileRpc("readonly", method)).toBe(false);
		expect(isAllowedMobileRpc("collaborate", method)).toBe(false);
	}
});

it("triggers reloadMcpSessions and invalidates slashCommandCache on install, update, toggle, and remove", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwd, events } = await makeCtx(onTestFinished);
	const receipt = { reloaded: 2, deferred: 0, failed: [] };
	const calls: Array<{ method: string; cwd?: string }> = [];
	const ctx: NshHostContext = {
		backend: {
			projectTrust: { read: () => ({ trusted: true }) } as never,
			sessions: {
				invalidateSlashCommandCache: (target?: string) => {
					calls.push({ method: "invalidate", cwd: target });
				},
				reloadMcpSessions: async (target?: string) => {
					calls.push({ method: "reload", cwd: target });
					return receipt;
				},
			} as never,
		},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([root]),
		emitEvent: (ev) => events.push(ev),
	};
	const router = createNshRouter(ctx);

	const localPkg = join(root, "reload-plugin");
	await mkdir(join(localPkg, "skills", "bio_demo"), { recursive: true });
	await writeFile(join(localPkg, "plugin.json"), JSON.stringify({ name: "bio-demo", version: "1.0.0" }));
	await writeFile(join(localPkg, "skills", "bio_demo", "SKILL.md"), "# Bio Demo\n");

	const preview1 = (await router.invoke("plugins.preview", [{ source: localPkg }])) as PluginPreviewResult;
	const installed = (await router.invoke("plugins.install", [
		{ source: localPkg, previewDigest: preview1.previewDigest },
	])) as PluginsInstallResult & { reloadReceipt?: typeof receipt };
	expect(installed.ok).toBe(true);
	expect(installed.reloadReceipt).toEqual(receipt);

	await writeFile(join(localPkg, "plugin.json"), JSON.stringify({ name: "bio-demo", version: "1.0.1" }));
	const preview2 = (await router.invoke("plugins.preview", [{ source: localPkg }])) as PluginPreviewResult;
	const updated = (await router.invoke("plugins.update", [
		{ installId: installed.installId, previewDigest: preview2.previewDigest },
	])) as PluginsInstallResult & { reloadReceipt?: typeof receipt };
	expect(updated.ok).toBe(true);
	expect(updated.reloadReceipt).toEqual(receipt);

	const toggled = (await router.invoke("plugins.toggle", [
		{ installId: installed.installId, enabled: false },
	])) as PluginsToggleResult & { reloadReceipt?: typeof receipt };
	expect(toggled.ok).toBe(true);
	expect(toggled.reloadReceipt).toEqual(receipt);

	const removed = (await router.invoke("plugins.remove", [
		{ installId: installed.installId },
	])) as PluginsRemoveResult & { reloadReceipt?: typeof receipt };
	expect(removed.ok).toBe(true);
	expect(removed.reloadReceipt).toEqual(receipt);

	expect(calls.filter((c) => c.method === "reload")).toHaveLength(4);
	expect(calls.filter((c) => c.method === "invalidate")).toHaveLength(4);
});

it("keeps committed plugin mutations succeeding when reloadMcpSessions throws", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwd, events } = await makeCtx(onTestFinished);
	let reloadAttempts = 0;
	const ctx: NshHostContext = {
		backend: {
			projectTrust: { read: () => ({ trusted: true }) } as never,
			sessions: {
				reloadMcpSessions: async () => {
					reloadAttempts += 1;
					throw new Error("simulated session reload failure");
				},
			} as never,
		},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([root]),
		emitEvent: (ev) => events.push(ev),
	};
	const router = createNshRouter(ctx);

	const preview = (await router.invoke("plugins.preview", [{ source: "literature" }])) as PluginPreviewResult;
	const installed = (await router.invoke("plugins.install", [
		{ source: "literature", previewDigest: preview.previewDigest },
	])) as PluginsInstallResult & { reloadReceipt?: unknown };
	expect(installed.ok).toBe(true);
	expect(installed.reloadReceipt).toBeUndefined();

	const toggled = (await router.invoke("plugins.toggle", [
		{ installId: installed.installId, enabled: false, cwd },
	])) as PluginsToggleResult;
	expect(toggled.ok).toBe(true);

	const removed = (await router.invoke("plugins.remove", [
		{ installId: installed.installId },
	])) as PluginsRemoveResult;
	expect(removed.ok).toBe(true);
	expect(reloadAttempts).toBe(3);
});

it("exposes read-only plugins.discoverLocalAntigravity wired to local-ag-discovery and rejects invalid args", async ({
	onTestFinished,
}) => {
	const { root, agentDir, cwd, ctx } = await makeCtx(onTestFinished);
	const agDir = join(root, "ag-plugins");
	await mkdir(join(agDir, "scientific-literature", "skills", "citation_checker"), { recursive: true });
	await writeFile(
		join(agDir, "scientific-literature", "plugin.json"),
		JSON.stringify({ name: "scientific-literature", displayName: "Scientific Literature", version: "1.1.0" }),
	);
	await writeFile(join(agDir, "scientific-literature", "LICENSE"), "Apache License Version 2.0");
	await writeFile(
		join(agDir, "scientific-literature", "skills", "citation_checker", "SKILL.md"),
		"# Citation Checker\n",
	);

	const { createPluginHandlers } = await import("./plugins");
	const handlers = createPluginHandlers(ctx, { localAgPluginsDir: agDir });
	const discovered = (await handlers["plugins.discoverLocalAntigravity"]?.()) as {
		pluginsDir: string;
		items: Array<{ pluginId: string; license: string; skillCount: number; alreadyImported: boolean }>;
	};
	expect(discovered.pluginsDir).toBe(agDir);
	expect(discovered.items).toHaveLength(1);
	expect(discovered.items[0]).toMatchObject({
		pluginId: "scientific-literature",
		license: "Apache-2.0",
		skillCount: 1,
		alreadyImported: false,
	});
	await expect(handlers["plugins.discoverLocalAntigravity"]?.({ pluginsDir: "/etc" })).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	expect(isAllowedMobileRpc("readonly", "plugins.discoverLocalAntigravity")).toBe(false);
	expect(isAllowedMobileRpc("collaborate", "plugins.discoverLocalAntigravity")).toBe(false);
	expect(agentDir).toBeTruthy();
	expect(cwd).toBeTruthy();
});
