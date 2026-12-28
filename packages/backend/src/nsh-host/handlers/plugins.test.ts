import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	DroneEvent,
	PluginDetailDto,
	PluginPreviewResult,
	PluginsCatalogResult,
	PluginsInstallResult,
	PluginsListResult,
	PluginsReadSkillDocResult,
	PluginsRemoveResult,
	PluginsToggleResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { describe, expect, it } from "vitest";
import { createNshRouter } from "../router";
import type { NshHostContext } from "../types";

async function makeCtx(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "drone-plugins-rpc-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const events: DroneEvent[] = [];
	const ctx: NshHostContext = {
		backend: { projectTrust: { read: () => ({ trusted: true }) } as never },
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([root]),
		emitEvent: (ev) => events.push(ev),
	};
	return { root, agentDir, cwd, ctx, events };
}

describe("plugins.* NSH RPC handlers", () => {
	it("serves plugins.catalog, preview, install, list, getDetail, toggle, and remove lifecycle", async ({
		onTestFinished,
	}) => {
		const { cwd, ctx, events } = await makeCtx(onTestFinished);
		const router = createNshRouter(ctx);

		const catalog = (await router.invoke("plugins.catalog", [{ query: "PubMed" }])) as PluginsCatalogResult;
		expect(catalog.packs.map((p) => p.packId)).toEqual(["literature"]);

		const preview = (await router.invoke("plugins.preview", [
			{ source: "literature" },
		])) as PluginPreviewResult;
		expect(preview.pluginKey).toBe("builtin:literature");
		expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/u);

		// Drifted digest is rejected
		await expect(
			router.invoke("plugins.install", [{ source: "literature", previewDigest: "deadbeef" }]),
		).rejects.toMatchObject({ code: "PREVIEW_DIGEST_MISMATCH" });

		// Valid digest installs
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
		expect(detail.skills).toHaveLength(5);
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
});
