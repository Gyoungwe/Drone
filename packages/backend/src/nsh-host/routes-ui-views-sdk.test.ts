import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	UiSpecV1,
	UiViewExportResult,
	UiViewGetResult,
	UiViewImportPreviewResult,
	UiViewsListResult,
} from "@gyoungwe/drone-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectTrustStore } from "../session-engine/engine";
import { createNshRouter } from "./router";
import type { DroneEvent, NshHostContext, NshHostError } from "./types";

function trySymlinkFile(target: string, linkPath: string): boolean {
	try {
		symlinkSync(target, linkPath, "file");
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) return false;
		throw error;
	}
}

const tempDirs: string[] = [];

function makeDir(prefix = "drone-ui-views-rpc-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sampleSpec(id = "my-qc-card", title = "My RNA-seq QC"): UiSpecV1 {
	return {
		schemaVersion: 1,
		id,
		title,
		description: "Custom QC panel",
		mounts: ["inline", "inspector"],
		root: "root",
		state: { padjMax: 0.05 },
		elements: {
			root: { type: "Stack", props: { direction: "column", gap: "md" }, children: ["m1", "btn1"] },
			m1: { type: "Metric", props: { label: "Pass Rate", value: "95%", tone: "ok" } },
			btn1: { type: "Button", props: { label: "Run QC", variant: "primary", actionId: "run_qc" } },
		},
		actions: {
			run_qc: { kind: "send_prompt", prompt: "Run FastQC with padj <= {{state.padjMax}}" },
		},
	};
}

function makeRouter(agentDir: string, defaultCwd: string, extra: Partial<NshHostContext> = {}) {
	const events: DroneEvent[] = [];
	const router = createNshRouter({
		agentDir,
		defaultCwd,
		workspaceRoots: new Set([defaultCwd]),
		backend: {},
		emitEvent: (ev) => events.push(ev),
		safeMode: false,
		safeModeReason: "none",
		...extra,
	});
	return { router, events };
}

describe("uiViews.* NSH RPC CRUD lifecycle", () => {
	it("supports list, get, save, rollback, and delete with event broadcast", async () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-ui-views-proj-");
		const { router, events } = makeRouter(agentDir, projectDir);

		const initial = (await router.invoke("uiViews.list", [{ cwd: projectDir }])) as UiViewsListResult;
		expect(initial.status).toBe("default");
		expect(initial.views).toEqual([]);
		expect(initial.templates.map((t) => t.id)).toEqual([
			"deg-summary",
			"literature-audit",
			"bioinfo-pipeline",
		]);

		const tpl = (await router.invoke("uiViews.get", [{ id: "deg-summary" }])) as UiViewGetResult;
		expect(tpl.view?.builtin).toBe(true);
		const tplExcluded = (await router.invoke("uiViews.get", [
			{ id: "deg-summary", includeBuiltin: false },
		])) as UiViewGetResult;
		expect(tplExcluded.view).toBeNull();

		const saved1 = (await router.invoke("uiViews.save", [
			{ scope: "global", spec: sampleSpec("v1", "Version 1"), summary: "create v1" },
		])) as UiViewsListResult;
		expect(saved1.status).toBe("ok");
		const snap1 = saved1.history[0]?.id;
		expect(snap1).toBeTruthy();

		const saved2 = (await router.invoke("uiViews.save", [
			{ scope: "global", spec: sampleSpec("v1", "Version 2"), summary: "update v1" },
		])) as UiViewsListResult;
		expect(saved2.views[0]?.spec.title).toBe("Version 2");

		const rolled = (await router.invoke("uiViews.rollback", [
			{ scope: "global", snapshotId: snap1 },
		])) as UiViewsListResult;
		expect(rolled.views[0]?.spec.title).toBe("Version 1");

		const afterDelete = (await router.invoke("uiViews.delete", [
			{ scope: "global", id: "v1" },
		])) as UiViewsListResult;
		expect(afterDelete.views).toEqual([]);
		expect(events.filter((e) => e.type === "ui_customization_updated")).toHaveLength(4);
	});
});

describe("uiViews.* NSH RPC sharing & security", () => {
	it("supports exportBundle, previewImport, and expectedHash-gated applyImport", async () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-ui-views-share-");
		new ProjectTrustStore(agentDir).set(projectDir, true);
		const { router, events } = makeRouter(agentDir, projectDir);

		await router.invoke("uiViews.save", [{ scope: "global", spec: sampleSpec("v1", "Shareable") }]);
		const exported = (await router.invoke("uiViews.exportBundle", [{ id: "v1" }])) as UiViewExportResult;
		expect(exported.bundle.format).toBe("drone-view");
		expect(exported.bundle.bundleVersion).toBe(1);

		const preview = (await router.invoke("uiViews.previewImport", [
			{ bundle: exported.json },
		])) as UiViewImportPreviewResult;
		expect(preview.spec.id).toBe("v1");
		expect(preview.riskSummary.actions).toHaveLength(1);
		expect(preview.previewHash).toMatch(/^[a-f0-9]{64}$/);

		await expect(
			router.invoke("uiViews.applyImport", [
				{ scope: "project", cwd: projectDir, bundle: exported.json, expectedHash: "0".repeat(64) },
			]),
		).rejects.toMatchObject({ code: "INVALID_PARAMS" });

		const imported = (await router.invoke("uiViews.applyImport", [
			{ scope: "project", cwd: projectDir, bundle: exported.json, expectedHash: preview.previewHash },
		])) as UiViewsListResult;
		expect(imported.views.some((v) => v.spec.id === "v1" && v.scope === "project")).toBe(true);
		expect(events.some((e) => e.type === "ui_customization_updated" && e.action === "import")).toBe(true);
	});
});

describe("uiViews.* NSH RPC strict validation, redaction, and safe mode", () => {
	it("enforces strict params, untrusted project rejection, path redaction, and safe mode shielding", async () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-ui-views-untrusted-");
		const { router } = makeRouter(agentDir, projectDir);

		await expect(router.invoke("uiViews.list", [{ extra: 1 }])).rejects.toMatchObject({
			code: "INVALID_PARAMS",
		} satisfies Partial<NshHostError>);
		await expect(
			router.invoke("uiViews.save", [
				JSON.parse('{"scope":"global","spec":{"schemaVersion":1},"__proto__":{"p":1}}'),
			]),
		).rejects.toMatchObject({ code: "INVALID_PARAMS" });
		await expect(
			router.invoke("uiViews.save", [{ scope: "project", cwd: projectDir, spec: sampleSpec() }]),
		).rejects.toMatchObject({ code: "PROJECT_UNTRUSTED" });
		await expect(router.invoke("uiViews.get", [{ id: "../etc/passwd" }])).rejects.toMatchObject({
			code: "INVALID_PARAMS",
		});

		const saved = (await router.invoke("uiViews.save", [
			{ scope: "global", spec: sampleSpec("safe-test", "Safe Mode Hidden") },
		])) as UiViewsListResult;
		const snapId = saved.history[0]?.id;

		const { router: safeRouter } = makeRouter(agentDir, projectDir, {
			safeMode: true,
			safeModeReason: "cli_flag",
		});
		expect(await safeRouter.invoke("uiViews.list", [])).toMatchObject({
			safeMode: true,
			status: "safe_mode",
			views: [],
		});
		expect(await safeRouter.invoke("uiViews.get", [{ id: "safe-test" }])).toMatchObject({
			safeMode: true,
			view: null,
		});
		expect(
			await safeRouter.invoke("uiViews.rollback", [{ scope: "global", snapshotId: snapId }]),
		).toMatchObject({
			status: "safe_mode",
			views: [],
		});

		const viewsDir = join(agentDir, "drone", "ui-overrides", "views");
		mkdirSync(viewsDir, { recursive: true });
		const outside = join(makeDir(), "outside.json");
		writeFileSync(outside, '{"schemaVersion":1,"views":[]}');
		rmSync(join(viewsDir, "views.json"), { force: true });
		if (trySymlinkFile(outside, join(viewsDir, "views.json"))) {
			const tampered = (await router.invoke("uiViews.list", [])) as UiViewsListResult;
			expect(tampered.status).toBe("tampered");
			expect(tampered.tamperReason).toBe("global: Symlink rejected");
			expect(tampered.tamperReason).not.toContain(agentDir);
		}
	});
});
