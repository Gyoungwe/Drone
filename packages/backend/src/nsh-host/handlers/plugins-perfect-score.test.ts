import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { buildBuiltinPackManifest, filterCatalogPacks } from "../../plugins/command-index";
import { buildPluginDetailDto, PluginRegistryStore } from "../../plugins/registry";
import { getSciencePack } from "../../plugins/science-packs";
import { REDACTED_PLACEHOLDER, SecretRedactor } from "../../plugins/stream-redactor";
import { redactToolResultEvent, redactTruncatedOutputFile } from "../../plugins/tool-result-redactor";
import { SidecarSupervisor } from "../../sidecars/supervisor";
import { CitationsViewerEngine } from "../../sidecars/viewers/citations";
import { renderViewerHtml } from "../../sidecars/viewers/viewer-html";
import type { NshHostContext } from "../types";
import { slashCommandHandlers } from "./slash-commands";

it("Citations Viewer stores bounded sanitized pages and renders dual-pane page locator + <mark> highlight", () => {
	const engine = new CitationsViewerEngine({
		instanceId: "cit-1",
		pluginKey: "builtin:literature",
		viewId: "citations",
	});
	const st = engine.loadAudit({
		title: "Nature Audit",
		manuscriptTitle: "Urban Greenery & Sleep (2026)",
		claims: [
			{
				id: "c1",
				claimText: "Green space improves sleep efficiency",
				verdict: "supported",
				locator: "p.2",
				page: 2,
				evidenceQuote: "sleep efficiency increased by 12%",
			},
		],
		pages: [
			{ page: 2, text: "Results:\u0000 sleep efficiency increased by 12% across cohorts.\r\n" },
			{ page: 1, text: "Introduction text." },
		],
	});
	expect(st.manuscriptTitle).toBe("Urban Greenery & Sleep (2026)");
	expect(st.pages.map((p) => p.page)).toEqual([1, 2]);
	expect(st.pages[1]?.text).not.toContain("\u0000");
	expect(st.pages[1]?.text).toContain("sleep efficiency increased by 12%");

	const html = renderViewerHtml({ viewId: "citations", instanceId: "cit-1", nonce: "n-1", csrfToken: "c-1" });
	expect(html).toContain("cit-layout");
	expect(html).toContain("‹ 上一页");
	expect(html).toContain("下一页 ›");
	expect(html).toContain("ev-mark");
	expect(html).toContain("← 带回讨论");
	expect(html).not.toContain("pdfjs-dist");
	expect(html).not.toContain("fonts.gstatic.com");
});

async function postSidecarJson(
	url: string,
	headers: Record<string, string>,
	body: Record<string, unknown>,
): Promise<Response> {
	return fetch(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Origin: new URL(url).origin,
			"Sec-Fetch-Site": "same-origin",
			...headers,
		},
		body: JSON.stringify(body),
	});
}

it("Dataset Viewer supports inline revision via POST /api/mutate with optimistic 409 conflict detection", async ({
	onTestFinished,
}) => {
	const dir = await mkdtemp(join(tmpdir(), "drone-ds-mutate-"));
	const supervisor = new SidecarSupervisor({ baseDataDir: dir });
	onTestFinished(async () => {
		await supervisor.stop({ pluginKey: "builtin:compute", viewId: "dataset" });
		await rm(dir, { recursive: true, force: true });
	});
	const opened = await supervisor.open({ pluginKey: "builtin:compute", viewId: "dataset", cwd: dir });
	const openedRun = await supervisor.action({
		instanceId: opened.instanceId,
		action: "open_run",
		payload: {
			title: "Clinical Endpoints",
			columns: ["Trial", "Dose"],
			rows: [{ id: "r1", values: { Trial: "NCT001", Dose: "50 mg/L" }, flags: ["unit_conflict"] }],
		},
	});
	expect(openedRun.ok).toBe(true);
	const rev1 = openedRun.revision ?? 1;
	const baseUrl = new URL(opened.url ?? "").origin;
	const issued = supervisor.issueBootstrapTicket(opened.instanceId);
	const csrf = issued.csrfToken;
	const baseHdrs = { "X-Drone-CSRF": csrf, "X-Drone-Instance": opened.instanceId };
	const exchange = await postSidecarJson(`${baseUrl}/api/session`, baseHdrs, {
		ticket: issued.ticket,
		csrfToken: csrf,
	});
	expect(exchange.status).toBe(200);
	const authedHdrs = { ...baseHdrs, Cookie: exchange.headers.get("set-cookie")?.split(";")[0] ?? "" };
	const okMut = await postSidecarJson(`${baseUrl}/api/mutate`, authedHdrs, {
		action: "update_run",
		expectedRevision: rev1,
		upsertRows: [{ id: "r1", values: { Trial: "NCT001", Dose: "50 mg" }, flags: [] }],
	});
	expect(okMut.status).toBe(200);
	const staleMut = await postSidecarJson(`${baseUrl}/api/mutate`, authedHdrs, {
		action: "update_run",
		expectedRevision: rev1,
		upsertRows: [{ id: "r1", values: { Trial: "NCT001", Dose: "stale" }, flags: [] }],
	});
	expect(staleMut.status).toBe(409);
	const dsHtml = renderViewerHtml({
		viewId: "dataset",
		instanceId: opened.instanceId,
		nonce: "n-2",
		csrfToken: csrf,
	});
	expect(dsHtml).toContain("ds-editor");
	expect(dsHtml).toContain("th.sortable");
	expect(dsHtml).toContain("exportCsv");
});

it("sessions.listSlashCommands injects enabled plugin /commands and excludes project-disabled ones", async ({
	onTestFinished,
}) => {
	const dir = await mkdtemp(join(tmpdir(), "drone-plugin-slash-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const projectA = join(dir, "proj-a");
	const projectB = join(dir, "proj-b");
	const litPack = getSciencePack("literature");
	const genPack = getSciencePack("genomics");
	if (!litPack || !genPack) throw new Error("missing builtin packs");
	const reg = new PluginRegistryStore(dir);
	reg.writeLocked({
		plugins: [
			{
				installId: "inst-lit",
				pluginKey: litPack.pluginKey,
				sourceKey: litPack.sourceKey,
				sourceKind: "builtin_pack",
				revision: "r1",
				activeRevision: "r1",
				scope: "global",
				enabled: true,
				disabledProjects: [projectB],
				disabledSkillIds: [],
				installedAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				manifest: buildBuiltinPackManifest(litPack),
			},
			{
				installId: "inst-gen",
				pluginKey: genPack.pluginKey,
				sourceKey: genPack.sourceKey,
				sourceKind: "builtin_pack",
				revision: "r1",
				activeRevision: "r1",
				scope: "global",
				enabled: true,
				disabledProjects: [],
				disabledSkillIds: [],
				installedAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				manifest: buildBuiltinPackManifest(genPack),
			},
		],
		componentOwners: {},
	});
	const ctx = {
		agentDir: dir,
		defaultCwd: projectA,
		backend: {
			sessions: {
				listActiveSessionRuntime: () => [],
				listSlashCommands: vi.fn(async () => []),
				listSlashCommandsForCwd: vi.fn(async () => []),
			},
		},
	} as unknown as NshHostContext;
	const handlers = slashCommandHandlers(ctx);
	const cmdsA = (await handlers["sessions.listSlashCommands"]?.("", projectA)) as Array<{
		name: string;
		source: string;
		description: string;
	}>;
	expect(cmdsA.some((c) => c.name === "papers" && c.source === "prompt")).toBe(true);
	expect(cmdsA.some((c) => c.name === "citation-audit")).toBe(true);
	expect(cmdsA.some((c) => c.name === "variant-evidence")).toBe(true);

	const cmdsB = (await handlers["sessions.listSlashCommands"]?.("", projectB)) as Array<{ name: string }>;
	expect(cmdsB.some((c) => c.name === "papers")).toBe(false);
	expect(cmdsB.some((c) => c.name === "variant-evidence")).toBe(true);
});

it("redactToolResultEvent scrubs content, nested cyclic details, and truncated fullOutputPath in tmpdir", async ({
	onTestFinished,
}) => {
	const dir = await mkdtemp(join(tmpdir(), "drone-redact-tool-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const secret = "ag_secret_canary_99887766";
	const redactor = new SecretRedactor();
	redactor.register(secret, "alphagenome");

	const spillFile = join(dir, "pi-bash-full-output.txt");
	await writeFile(spillFile, `header\nKEY=${secret}\nfooter`, "utf8");
	const linkFile = join(dir, "symlink-spill.txt");
	await symlink(spillFile, linkFile);
	expect(redactTruncatedOutputFile(linkFile, redactor)).toBe(false);

	const details: Record<string, unknown> = {
		fullOutputPath: spillFile,
		nested: { stderr: `Authorization: Bearer ${secret}` },
	};
	details.self = details;
	const res = redactToolResultEvent(
		{ content: [{ type: "text", text: `output=${secret}` }], details },
		redactor,
	);
	expect(res).toBeDefined();
	expect(JSON.stringify(res?.content)).not.toContain(secret);
	expect(JSON.stringify(res?.content)).toContain(REDACTED_PLACEHOLDER);
	const redactedDetails = res?.details as { nested: { stderr: string } };
	expect(redactedDetails.nested.stderr).not.toContain(secret);
	expect(redactedDetails.nested.stderr).toContain(REDACTED_PLACEHOLDER);
	const diskText = await readFile(spillFile, "utf8");
	expect(diskText).not.toContain(secret);
	expect(diskText).toContain(REDACTED_PLACEHOLDER);
});

it("exposes bilingual skill DTOs, sourceDisplay, per-prompt viewIds, and connectors requiresAccount=true", () => {
	const packs = filterCatalogPacks(new Map());
	const lit = packs.find((p) => p.packId === "literature");
	const clin = packs.find((p) => p.packId === "clinical");
	const ws = packs.find((p) => p.packId === "workspace");
	expect(lit?.sourceDisplay).toBe("science-skills @ 370f8f33");
	expect(ws?.sourceDisplay).toContain("Zotero");
	expect(ws?.requiresAccount).toBe(true);
	expect(clin?.promptItems?.map((p) => p.viewId)).toEqual(["dataset", "dataset", "citations"]);

	const litPack = getSciencePack("literature");
	if (!litPack) throw new Error("missing literature pack");
	const detail = buildPluginDetailDto({
		rootDir: "/tmp/nonexistent-plugins-root",
		registry: { schemaVersion: 1, revision: 0, updatedAt: "", plugins: [], componentOwners: {} },
		manifest: buildBuiltinPackManifest(litPack),
		pack: litPack,
	});
	expect(detail.sourceDisplay).toBe("science-skills @ 370f8f33");
	expect(detail.promptItems?.length).toBe(3);
	const pubmed = detail.skills.find((s) => s.id === "pubmed_database");
	expect(pubmed?.name).toContain("PubMed");
	expect(pubmed?.nameEn).toBe("PubMed Literature");
	expect(pubmed?.descriptionEn).toContain("PubMed");
});
