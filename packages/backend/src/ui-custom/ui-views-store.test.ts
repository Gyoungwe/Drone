import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DRONE_SAFE_MODE_ENV, MAX_HISTORY_SNAPSHOTS, type UiSpecV1 } from "@gyoungwe/drone-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectTrustStore } from "../session-engine/engine";
import { autoFixUiSpec } from "./ui-spec-autofix";
import { validateUiSpecV1 } from "./ui-spec-schema";
import { BUILTIN_UI_VIEW_TEMPLATES, getBuiltinUiViewTemplate } from "./ui-view-templates";
import { createUiViewsStore } from "./ui-views-store";

const DIR_SYMLINK_TYPE = process.platform === "win32" ? "junction" : "dir";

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

function makeDir(prefix = "drone-ui-views-store-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSpec(id: string, title = `View ${id}`): UiSpecV1 {
	return {
		schemaVersion: 1,
		id,
		title,
		mounts: ["inline", "inspector"],
		root: "root",
		elements: {
			root: { type: "Stack", props: { direction: "column", gap: "md" }, children: ["txt"] },
			txt: { type: "Text", props: { content: `Content for ${title}`, variant: "body" } },
		},
	};
}

describe("Built-in bioinformatics UiSpecV1 templates", () => {
	it("provides 3 strictly valid templates with zero autofix warnings and supports cloning", () => {
		expect(BUILTIN_UI_VIEW_TEMPLATES.map((t) => t.id)).toEqual([
			"deg-summary",
			"literature-audit",
			"bioinfo-pipeline",
		]);
		for (const tpl of BUILTIN_UI_VIEW_TEMPLATES) {
			expect(() => validateUiSpecV1(tpl)).not.toThrow();
			expect(autoFixUiSpec(tpl).warnings).toEqual([]);
		}
		const clone = getBuiltinUiViewTemplate("deg-summary");
		expect(clone).not.toBeNull();
		const customized: UiSpecV1 = { ...(clone as UiSpecV1), id: "my-deg-card", title: "Lab DEG Card" };
		const saved = createUiViewsStore(makeDir()).save("global", customized, "Clone deg-summary");
		expect(saved.views.map((v) => v.spec.id)).toEqual(["my-deg-card"]);
	});
});

describe("Sealed UI views store: persistence & 20-version history rollback", () => {
	it("seals views in ~/.pi/agent/drone/ui-overrides/views/, keeps 20 snapshots, and supports rollback & delete", () => {
		const store = createUiViewsStore(makeDir());
		for (let i = 1; i <= MAX_HISTORY_SNAPSHOTS + 3; i += 1) {
			store.save("global", makeSpec("qc-card", `Version ${i}`), `Save v${i}`);
		}
		const listed = store.list();
		expect(listed.status).toBe("ok");
		expect(listed.history).toHaveLength(MAX_HISTORY_SNAPSHOTS);
		expect(listed.views[0]?.spec.title).toBe(`Version ${MAX_HISTORY_SNAPSHOTS + 3}`);

		const oldestRetained = listed.history.at(-1)?.id;
		expect(oldestRetained).toBeTruthy();
		expect(store.rollback("global", oldestRetained as string).views[0]?.spec.title).toBe("Version 4");
		expect(store.delete("global", "qc-card", "Remove qc-card")).toMatchObject({
			views: [],
			status: "default",
		});
	});

	it("fails closed on disk tampering and hardlinks without leaking paths", () => {
		const agentDir = makeDir();
		const store = createUiViewsStore(agentDir);
		store.save("global", makeSpec("v1", "Sealed"));

		const viewsFile = join(agentDir, "drone", "ui-overrides", "views", "views.json");
		writeFileSync(viewsFile, JSON.stringify({ schemaVersion: 1, views: [makeSpec("evil", "Tampered")] }));
		const tampered = store.list();
		expect(tampered).toMatchObject({
			status: "tampered",
			views: [],
			tamperReason: "global: Seal SHA-256 mismatch",
		});
		expect(tampered.tamperReason).not.toContain(agentDir);
		expect(() => store.save("global", makeSpec("v2"))).toThrow(/tampered/i);

		const agentDir2 = makeDir();
		const store2 = createUiViewsStore(agentDir2);
		store2.save("global", makeSpec("h1", "Hardlink Test"));
		linkSync(
			join(agentDir2, "drone", "ui-overrides", "views", "views.json"),
			join(makeDir(), "views-hardlink.json"),
		);
		expect(store2.list()).toMatchObject({ status: "tampered", views: [] });
	});
});

describe("Sealed UI views store: symlinks, project trust, and Safe Mode", () => {
	it("fails closed on directory junctions and file symlinks (Windows-safe)", () => {
		const agentDir3 = makeDir();
		const outsideDir = makeDir("drone-outside-views-");
		mkdirSync(join(agentDir3, "drone", "ui-overrides"), { recursive: true });
		symlinkSync(outsideDir, join(agentDir3, "drone", "ui-overrides", "views"), DIR_SYMLINK_TYPE);
		expect(createUiViewsStore(agentDir3).list()).toMatchObject({
			status: "tampered",
			tamperReason: "global: Symlink rejected",
		});

		const agentDir4 = makeDir();
		const viewsDir4 = join(agentDir4, "drone", "ui-overrides", "views");
		mkdirSync(viewsDir4, { recursive: true });
		const outsideFile = join(makeDir(), "outside-views.json");
		writeFileSync(outsideFile, '{"schemaVersion":1,"views":[]}');
		if (trySymlinkFile(outsideFile, join(viewsDir4, "views.json"))) {
			expect(createUiViewsStore(agentDir4).list()).toMatchObject({
				status: "tampered",
				tamperReason: "global: Symlink rejected",
			});
		}
	});

	it("enforces project trust and completely masks all custom L2 views in Safe Mode", () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-ui-views-proj-");
		const store = createUiViewsStore(agentDir, { cwd: projectDir });

		expect(() => store.save("project", makeSpec("p1"))).toThrow(/PROJECT_UNTRUSTED/);
		store.save("global", makeSpec("g1", "Global View"));

		new ProjectTrustStore(agentDir).set(projectDir, true);
		const trustedStore = createUiViewsStore(agentDir, { cwd: projectDir });
		trustedStore.save("project", makeSpec("p1", "Project View"));
		expect(
			trustedStore
				.list()
				.views.map((v) => v.spec.id)
				.sort(),
		).toEqual(["g1", "p1"]);

		const safeStore = createUiViewsStore(agentDir, { cwd: projectDir, safeMode: true });
		expect(safeStore.list()).toMatchObject({ status: "safe_mode", safeMode: true, views: [] });
		expect(safeStore.get("g1")).toMatchObject({ status: "safe_mode", safeMode: true, view: null });

		vi.stubEnv(DRONE_SAFE_MODE_ENV, "1");
		const envSafeStore = createUiViewsStore(agentDir, { cwd: projectDir });
		expect(envSafeStore.list()).toMatchObject({ status: "safe_mode", safeMode: true, views: [] });
	});

	it("case-folds view IDs consistently across global and project scopes without duplicates", () => {
		const agentDir = makeDir();
		const projectDir = makeDir("drone-ui-views-case-");
		new ProjectTrustStore(agentDir).set(projectDir, true);
		const store = createUiViewsStore(agentDir, { cwd: projectDir });

		store.save("global", makeSpec("MyDegCard", "Global DEG"));
		const merged = store.save("project", makeSpec("mydegcard", "Project Override"));
		expect(merged.views).toHaveLength(1);
		expect(merged.views[0]).toMatchObject({
			scope: "project",
			spec: { id: "mydegcard", title: "Project Override" },
		});
		expect(store.get("MYDEGCARD").view?.spec.title).toBe("Project Override");

		const afterDelete = store.delete("project", "MYDEGCARD");
		expect(afterDelete.views).toHaveLength(1);
		expect(afterDelete.views[0]).toMatchObject({
			scope: "global",
			spec: { id: "MyDegCard", title: "Global DEG" },
		});
	});
});
