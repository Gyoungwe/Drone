import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DroneEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import { afterEach, expect, it } from "vitest";
import { buildBuiltinPackManifest } from "../../plugins/command-index";
import { PluginRegistryStore } from "../../plugins/registry";
import { getSciencePack } from "../../plugins/science-packs";
import { buildSidecarThemeTokens, renderPreloadScript } from "../../sidecars/preload-bridge";
import { createScienceViewerTools } from "../../sidecars/viewers/session-tools";
import { renderViewerHtml } from "../../sidecars/viewers/viewer-html";
import type { NshHostContext } from "../types";
import { createPluginSidecarHandlers } from "./plugins-sidecars";

const tempDirs: string[] = [];

function makeTmpDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeCtx(agentDir: string, cwd: string, events: DroneEvent[]): NshHostContext {
	const reg = new PluginRegistryStore(agentDir);
	const packs = ["literature", "compute"]
		.map((id) => getSciencePack(id))
		.filter((p): p is NonNullable<typeof p> => Boolean(p));
	reg.writeLocked({
		plugins: packs.map((pack, idx) => ({
			installId: `inst-${idx + 1}`,
			pluginKey: pack.pluginKey,
			sourceKey: pack.sourceKey,
			sourceKind: "builtin_pack" as const,
			revision: "r1",
			activeRevision: "r1",
			scope: "global" as const,
			enabled: true,
			disabledProjects: [],
			disabledSkillIds: [],
			installedAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			manifest: buildBuiltinPackManifest(pack),
		})),
		componentOwners: {},
	});
	return {
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		backend: {} as NshHostContext["backend"],
		emitEvent: (ev) => events.push(ev),
	};
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

it("P0-1 + P1-3: renders bridge review/theme/exportCsv hooks and dataset empty prompt", () => {
	const preload = renderPreloadScript("inst_p01", buildSidecarThemeTokens("glass"));
	expect(preload).toContain("type:'sidecar:review_snippet'");
	expect(preload).toContain("type:'sidecar:export_csv'");
	expect(preload).toContain("else if(msg.theme)applyTheme(msg.theme)");
	expect(preload).toContain("#A65438");

	const dsHtml = renderViewerHtml({
		viewId: "dataset",
		instanceId: "inst_p01",
		nonce: "n1",
		csrfToken: "tok",
	});
	expect(dsHtml).toContain("选择当前项目的数据整理记录");
	expect(dsHtml).not.toContain("location.href='/api/export.csv'");
	expect(dsHtml).toContain("exportCsv()");
	expect(dsHtml).toContain('setCsrfToken("tok")');
});

it("P0-1: restores same-session CSRF on GET / and /api/csrf and emits sidecar.reviewSnippet", async () => {
	const root = makeTmpDir("drone-p01-");
	const events: DroneEvent[] = [];
	const ctx = makeCtx(join(root, "agent"), join(root, "proj"), events);
	const sidecars = createPluginSidecarHandlers(ctx);
	try {
		const opened = (await sidecars.handlers["plugins.openSidecar"]?.({
			pluginKey: "builtin:literature",
			viewId: "citations",
			cwd: ctx.defaultCwd,
			sessionId: "sess-p01",
			themeMode: "glass",
		})) as { instanceId: string; url: string; bootstrapTicket: string; csrfToken: string };
		const origin = new URL(opened.url).origin;
		const hdrs = {
			Origin: origin,
			"Content-Type": "application/json",
			"X-Drone-CSRF": opened.csrfToken,
			"X-Drone-Instance": opened.instanceId,
		};
		const sessionRes = await fetch(`${origin}/api/session`, {
			method: "POST",
			headers: hdrs,
			body: JSON.stringify({ ticket: opened.bootstrapTicket, csrfToken: opened.csrfToken }),
		});
		expect(sessionRes.status).toBe(200);
		const cookie = sessionRes.headers.get("set-cookie")?.split(";")[0] ?? "";
		const rootRes = await fetch(`${origin}/`, { headers: { Cookie: cookie } });
		expect(rootRes.headers.get("x-drone-csrf")).toBe(opened.csrfToken);
		expect(await rootRes.text()).toContain(`setCsrfToken(${JSON.stringify(opened.csrfToken)})`);
		const csrfRes = await fetch(`${origin}/api/csrf`, { headers: { Cookie: cookie } });
		expect(await csrfRes.json()).toMatchObject({ csrfToken: opened.csrfToken });
		const reviewRes = await fetch(`${origin}/_sidecar/send-message`, {
			method: "POST",
			headers: { ...hdrs, Cookie: cookie },
			body: JSON.stringify({ reviewSnippet: "Claim verified", locator: "p.14", viewId: "citations" }),
		});
		expect(reviewRes.status).toBe(200);
		expect(sidecars.supervisor.getReviewMessages(opened.instanceId)).toContainEqual(
			expect.objectContaining({
				reviewSnippet: "Claim verified",
				locator: "p.14",
				viewId: "citations",
				requiresUserReview: true,
			}),
		);
	} finally {
		await sidecars.supervisor.disposeAll();
	}
});

it("P0-2 + P0-3 + P1-4: unifies shared view owner instance, emits sessionId/pluginKey on AI writes, and exposes typed schemas", async () => {
	const root = makeTmpDir("drone-p02-");
	const events: DroneEvent[] = [];
	const ctx = makeCtx(join(root, "agent"), join(root, "proj"), events);
	const sidecars = createPluginSidecarHandlers(ctx);
	try {
		const fromGenomics = (await sidecars.handlers["plugins.openSidecar"]?.({
			pluginKey: "builtin:genomics",
			viewId: "dataset",
			cwd: ctx.defaultCwd,
			sessionId: "sess-shared",
		})) as { instanceId: string; pluginKey: string };
		const fromCompute = (await sidecars.handlers["plugins.openSidecar"]?.({
			pluginKey: "builtin:compute",
			viewId: "dataset",
			cwd: ctx.defaultCwd,
			sessionId: "sess-shared",
		})) as { instanceId: string; pluginKey: string };
		expect(fromGenomics.instanceId).toBe(fromCompute.instanceId);
		expect(fromGenomics.pluginKey).toBe("builtin:compute");

		const tools = createScienceViewerTools({
			supervisor: sidecars.supervisor,
			cwd: ctx.defaultCwd,
			getSessionId: () => "sess-shared",
		});
		const openRunTool = tools.find((t) => t.name === "dataset_open_run");
		expect(openRunTool?.parameters).toMatchObject({
			type: "object",
			properties: expect.objectContaining({ rows: expect.any(Object), title: expect.any(Object) }),
		});

		events.length = 0;
		await openRunTool?.execute(
			"call-1",
			{ title: "Variant Table", columns: ["gene"], rows: [{ id: "r1", values: { gene: "TP53" } }] },
			undefined,
			undefined,
			{ cwd: ctx.defaultCwd } as never,
		);
		expect(
			events.find(
				(e) => e.type === "sidecar.statusChanged" && e.viewId === "dataset" && e.sessionId === "sess-shared",
			),
		).toMatchObject({
			instanceId: fromGenomics.instanceId,
			pluginKey: "builtin:compute",
			sessionId: "sess-shared",
			status: "running",
		});
	} finally {
		await sidecars.supervisor.disposeAll();
	}
});
