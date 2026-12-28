import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildBuiltinPackManifest } from "../../plugins/command-index";
import { expandPluginSlashCommand } from "../../plugins/plugin-slash-commands";
import { PluginRegistryStore } from "../../plugins/registry";
import { getSciencePack } from "../../plugins/science-packs";
import { getScienceProvider } from "../../plugins/science-providers";
import { registerHostPluginSecurityContext } from "../../plugins/session-skill-env";
import { REDACTED_PLACEHOLDER, SecretRedactor } from "../../plugins/stream-redactor";
import {
	redactToolResultEvent,
	redactTruncatedOutputFile,
	redactValueDeep,
} from "../../plugins/tool-result-redactor";
import { SidecarSupervisor } from "../../sidecars/supervisor";
import { CitationsViewerEngine } from "../../sidecars/viewers/citations";
import { CuratedDatasetViewerEngine } from "../../sidecars/viewers/dataset";
import { renderViewerHtml } from "../../sidecars/viewers/viewer-html";
import { SessionHeartbeatTracker } from "../events-bridge-heartbeat";
import type { NshHostContext } from "../types";
import { createPluginSidecarHandlers } from "./plugins-sidecars";

const CANARY = "sk_r5_canary_secret_445566!";

it("redactValueDeep + redactToolResultEvent scrub shared DAGs, cycles, Error objects, and structuredContent", () => {
	const redactor = new SecretRedactor();
	redactor.register(CANARY, "test-secret");

	const shared = { token: `Bearer ${CANARY}` };
	const dag: Record<string, unknown> = { a: shared, b: shared };
	dag.self = dag;
	const dagRes = redactValueDeep(dag, redactor);
	const outDag = dagRes.value as {
		a: { token: string };
		b: { token: string };
		self: { a: { token: string } };
	};
	expect(outDag.a.token).not.toContain(CANARY);
	expect(outDag.b.token).not.toContain(CANARY);
	expect(outDag.b).toBe(outDag.a);
	expect(outDag.self).toBe(outDag);
	expect(outDag.self.a.token).toContain(REDACTED_PLACEHOLDER);

	const causeErr = new Error(`inner cause ${CANARY}`);
	const err = new Error(`outer boom ${CANARY}`, { cause: causeErr });
	(err as unknown as Record<string, unknown>).rawHeader = CANARY;
	const errRes = redactValueDeep(err, redactor).value as Error & { rawHeader?: string; cause?: Error };
	expect(errRes).toBeInstanceOf(Error);
	expect(errRes.message).not.toContain(CANARY);
	expect(errRes.stack).not.toContain(CANARY);
	expect(errRes.cause?.message).not.toContain(CANARY);
	expect(errRes.rawHeader).toBe(REDACTED_PLACEHOLDER);

	const ev = redactToolResultEvent(
		{ content: [{ type: "text", text: "ok" }], structuredContent: { key: CANARY } },
		redactor,
	);
	expect((ev?.structuredContent as { key?: string } | undefined)?.key).toBe(REDACTED_PLACEHOLDER);
});

it("redactTruncatedOutputFile enforces basename prefix allowlist and stream-redacts oversized files", async ({
	onTestFinished,
}) => {
	const dir = await mkdtemp(join(tmpdir(), "drone-r5-spill-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const redactor = new SecretRedactor();
	redactor.register(CANARY, "spill");

	const disallowed = join(dir, "arbitrary-user-file.txt");
	await writeFile(disallowed, `secret=${CANARY}`, "utf8");
	expect(redactTruncatedOutputFile(disallowed, redactor)).toBe(false);
	expect(await readFile(disallowed, "utf8")).toContain(CANARY);

	const spill = join(dir, "pi-bash-large-output.log");
	const payload = `${"x".repeat(120)}${CANARY}${"y".repeat(120)}${CANARY}${"z".repeat(120)}`;
	await writeFile(spill, payload, "utf8");
	expect(redactTruncatedOutputFile(spill, redactor, { streamThresholdBytes: 64, chunkBytes: 70 })).toBe(true);
	const scrubbed = await readFile(spill, "utf8");
	expect(scrubbed).not.toContain(CANARY);
	expect(scrubbed).toContain(REDACTED_PLACEHOLDER);

	// B4: Multi-byte UTF-8 ("中文密钥") split across chunk boundary at byte 4 (64-byte chunk min)
	const zhSecret = "中文密钥";
	const zhRedactor = new SecretRedactor();
	zhRedactor.register(zhSecret, "zh-key");
	const zhSpill = join(dir, "pi-output-utf8-boundary.log");
	// 60 ASCII bytes + "中文密钥" (12 UTF-8 bytes) => byte 64 splits inside the 2nd Chinese char (byte 4 of "中文密钥")!
	const zhPayload = `${"a".repeat(60)}${zhSecret}尾段正常文本`;
	await writeFile(zhSpill, zhPayload, "utf8");
	expect(redactTruncatedOutputFile(zhSpill, zhRedactor, { streamThresholdBytes: 32, chunkBytes: 64 })).toBe(
		true,
	);
	const zhScrubbed = await readFile(zhSpill, "utf8");
	expect(zhScrubbed).not.toContain("\uFFFD");
	expect(zhScrubbed).not.toContain(zhSecret);
	expect(zhScrubbed).toContain(REDACTED_PLACEHOLDER);
	expect(zhScrubbed).toContain("尾段正常文本");
});

it("SessionHeartbeatTracker redacts both assigned and bare canary secrets in tool_execution_update", async ({
	onTestFinished,
}) => {
	const dir = await mkdtemp(join(tmpdir(), "drone-r5-hb-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const redactor = new SecretRedactor();
	redactor.register(CANARY, "ncbi");
	const unregister = registerHostPluginSecurityContext(dir, {
		redactor,
		accountStore: {} as never,
		grantService: {} as never,
		injector: {} as never,
		registry: {} as never,
	});
	onTestFinished(unregister);

	const tracker = new SessionHeartbeatTracker({ agentDir: dir, throttleMs: 0 });
	const ev = tracker.mapToolExecutionUpdate("s1", "m1", {
		type: "tool_execution_update",
		toolCallId: "tc-1",
		toolName: "bash",
		partialResult: { content: [{ type: "text", text: `NCBI_API_KEY=${CANARY} bare=${CANARY}` }] },
	} as never);
	expect(ev?.steps?.[0]?.detail).toBeDefined();
	expect(ev?.steps?.[0]?.detail).not.toContain(CANARY);
	expect(ev?.steps?.[0]?.detail).toContain(REDACTED_PLACEHOLDER);
});

it("POST /api/mutate rejects non-JSON Content-Type with HTTP 415", async ({ onTestFinished }) => {
	const dir = await mkdtemp(join(tmpdir(), "drone-r5-415-"));
	const supervisor = new SidecarSupervisor({ baseDataDir: dir });
	onTestFinished(async () => {
		await supervisor.stop({ pluginKey: "builtin:compute", viewId: "dataset" });
		await rm(dir, { recursive: true, force: true });
	});
	const opened = await supervisor.open({ pluginKey: "builtin:compute", viewId: "dataset", cwd: dir });
	const origin = new URL(opened.url ?? "").origin;
	const res = await fetch(`${origin}/api/mutate`, {
		method: "POST",
		headers: {
			Origin: origin,
			"Sec-Fetch-Site": "same-origin",
			"Content-Type": "text/plain",
			"X-Drone-Instance": opened.instanceId,
		},
		body: JSON.stringify({ action: "update_run" }),
	});
	expect(res.status).toBe(415);
});

it("Dataset filters prototype keys and preserves columnLabels; Citations clear() resets metadata; viewers render localized UI", () => {
	const ds = new CuratedDatasetViewerEngine({
		instanceId: "ds-1",
		pluginKey: "builtin:compute",
		viewId: "dataset",
	});
	const st = ds.openRun({
		title: "Trial Data",
		columns: [{ key: "n_patients", label: "样本量" }, "__proto__", "constructor", "prototype", "pfs_months"],
		columnLabels: { pfs_months: "无进展生存期（月）", __proto__: "bad" },
		rows: [{ id: "r1", values: { n_patients: 120, pfs_months: 11.4 }, flags: ["unit_conflict"] }],
	});
	expect(st.columns).toEqual(["n_patients", "pfs_months"]);
	expect(st.columnLabels).toEqual({ n_patients: "样本量", pfs_months: "无进展生存期（月）" });

	const cit = new CitationsViewerEngine({
		instanceId: "cit-1",
		pluginKey: "builtin:literature",
		viewId: "citations",
	});
	cit.loadAudit({
		title: "Custom Title",
		manuscriptName: "draft.pdf",
		manuscriptTitle: "Draft Paper",
		artifactId: "art-1",
		claims: [],
	});
	cit.clear();
	const cleared = cit.getState();
	expect(cleared.title).toBe("Citations Audit");
	expect(cleared.manuscriptName).toBeUndefined();
	expect(cleared.manuscriptTitle).toBeUndefined();
	expect(cleared.artifactId).toBeUndefined();

	const citHtml = renderViewerHtml({ viewId: "citations", instanceId: "cit-1", nonce: "n1" });
	expect(citHtml).toContain("btn-ghost");
	expect(citHtml).toContain("cit-page-pill");
	expect(citHtml).toContain("ensureShell");
	expect(citHtml).toContain("已支持");

	const dsHtml = renderViewerHtml({ viewId: "dataset", instanceId: "ds-1", nonce: "n2" });
	expect(dsHtml).toContain("editBaseRevision");
	expect(dsHtml).toContain("parseSortNum");
	expect(dsHtml).toContain("单位冲突");
	expect(dsHtml).toContain("ensureShell");
});

it("plugins.openSidecar throws PLUGIN_NOT_ENABLED when owner pack is not installed or project-disabled", async ({
	onTestFinished,
}) => {
	const dir = await mkdtemp(join(tmpdir(), "drone-r5-open-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const ctx: NshHostContext = {
		backend: {},
		agentDir: dir,
		defaultCwd: dir,
		workspaceRoots: new Set([dir]),
		emitEvent: () => undefined,
	};
	const bundle = createPluginSidecarHandlers(ctx);
	onTestFinished(() => bundle.supervisor.disposeAll());
	await expect(
		bundle.handlers["plugins.openSidecar"]?.({
			pluginKey: "builtin:literature",
			viewId: "citations",
			cwd: dir,
		}),
	).rejects.toMatchObject({ code: "PLUGIN_NOT_ENABLED" });
});

it("expandPluginSlashCommand expands enabled plugin commands, preserves builtins, and checks provider tokenFallback", async ({
	onTestFinished,
}) => {
	const dir = await mkdtemp(join(tmpdir(), "drone-r5-cmd-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const litPack = getSciencePack("literature");
	const genPack = getSciencePack("genomics");
	if (!litPack || !genPack) throw new Error("missing packs");
	new PluginRegistryStore(dir).writeLocked({
		plugins: [litPack, genPack].map((pack, idx) => ({
			installId: `i-${idx}`,
			pluginKey: pack.pluginKey,
			sourceKey: pack.sourceKey,
			sourceKind: "builtin_pack",
			revision: "r1",
			activeRevision: "r1",
			scope: "global",
			enabled: true,
			disabledProjects: [],
			disabledSkillIds: [],
			installedAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			manifest: buildBuiltinPackManifest(pack),
		})),
		componentOwners: {},
	});

	const expanded = expandPluginSlashCommand(dir, dir, "/papers urban green space sleep");
	expect(expanded).toContain("检索论文");
	expect(expanded).toContain("urban green space sleep");
	expect(expandPluginSlashCommand(dir, dir, "/compact focus")).toBeNull();
	expect(expandPluginSlashCommand(dir, dir, "/papers foo", new Set(["papers"]))).toBeNull();
	const atlasExpanded = expandPluginSlashCommand(dir, dir, "/atlas rs12345");
	expect(atlasExpanded).toContain("alphagenome");
	expect(atlasExpanded).toContain("rs12345");

	expect(getScienceProvider("notion-remote")?.tokenFallback).toBe("integration_token");
	expect(getScienceProvider("github-remote")?.tokenFallback).toBeUndefined();
	expect(getScienceProvider("drive")?.tokenFallback).toBeUndefined();
});
