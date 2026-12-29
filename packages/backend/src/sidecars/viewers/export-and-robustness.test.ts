import { symlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import type {
	PluginsExportSidecarDatasetResult,
	PluginsSidecarStatusDto,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { afterEach, expect, it } from "vitest";
import { createPluginSidecarHandlers } from "../../nsh-host/handlers/plugins-sidecars";
import type { NshHostContext } from "../../nsh-host/types";
import { buildBuiltinPackManifest, getSciencePack, PluginRegistryStore } from "../../plugins";
import { ArtifactAccessRegistry } from "../artifact-access";
import { ExternalSidecarRunner, proxyExternalSidecarRequest } from "../external-runner";
import { SidecarSupervisor } from "../supervisor";
import { CitationsViewerEngine } from "./citations";
import { CuratedDatasetViewerEngine } from "./dataset";
import { buildSafeCsvWithMeta, buildSafeXlsxWithMeta } from "./dataset-xlsx-export";
import { isSupportedPdfjsVersion } from "./offline-pdfjs-assets";
import { CITATIONS_UI_HELPERS_JS, saveUploadedReferencePdf } from "./viewer-citations-ui";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

function trySymlinkFile(target: string, linkPath: string): boolean {
	try {
		symlinkSync(target, linkPath, "file");
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) return false;
		throw err;
	}
}

function unzipStrings(zip: Buffer): Map<string, string> {
	expect(zip.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
	const eocdIdx = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
	expect(eocdIdx).toBeGreaterThan(0);
	const totalEntries = zip.readUInt16LE(eocdIdx + 10);
	let offset = zip.readUInt32LE(eocdIdx + 16);
	const files = new Map<string, string>();
	for (let i = 0; i < totalEntries; i++) {
		const method = zip.readUInt16LE(offset + 10);
		const compSize = zip.readUInt32LE(offset + 20);
		const nameLen = zip.readUInt16LE(offset + 28);
		const extraLen = zip.readUInt16LE(offset + 30);
		const commentLen = zip.readUInt16LE(offset + 32);
		const localOff = zip.readUInt32LE(offset + 42);
		const name = zip.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
		offset += 46 + nameLen + extraLen + commentLen;
		const dataStart = localOff + 30 + zip.readUInt16LE(localOff + 26) + zip.readUInt16LE(localOff + 28);
		const comp = zip.subarray(dataStart, dataStart + compSize);
		files.set(name, (method === 8 ? inflateRawSync(comp) : comp).toString("utf8"));
	}
	return files;
}

async function setupExportHarness() {
	const root = await mkdtemp(join(tmpdir(), "drone-export-p04-"));
	const [agentDir, cwd, outsideDir] = [join(root, "agent"), join(root, "project"), join(root, "outside")];
	await Promise.all([agentDir, cwd, outsideDir].map((d) => mkdir(d, { recursive: true })));
	const computePack = getSciencePack("compute");
	if (!computePack) throw new Error("missing compute pack");
	new PluginRegistryStore(agentDir).writeLocked({
		plugins: [
			{
				installId: "comp-1",
				pluginKey: computePack.pluginKey,
				sourceKey: computePack.sourceKey,
				sourceKind: "builtin_pack",
				revision: "r1",
				activeRevision: "r1",
				scope: "global",
				enabled: true,
				disabledProjects: [],
				disabledSkillIds: [],
				installedAt: new Date(0).toISOString(),
				updatedAt: new Date(0).toISOString(),
				manifest: buildBuiltinPackManifest(computePack),
			},
		],
		componentOwners: {},
	});
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		emitEvent: () => undefined,
	};
	const bundle = createPluginSidecarHandlers(ctx);
	cleanups.push(async () => {
		await bundle.supervisor.disposeAll();
		await rm(root, { recursive: true, force: true });
	});
	const call = (m: string, arg?: unknown) => bundle.handlers[m]?.(arg);
	const opened = (await call("plugins.openSidecar", {
		pluginKey: "builtin:compute",
		viewId: "dataset",
		cwd,
	})) as PluginsSidecarStatusDto;
	await call("plugins.sidecarAction", {
		instanceId: opened.instanceId,
		action: "open_run",
		payload: {
			runId: "run_alpha",
			columns: ["gene", "payload", "score"],
			rows: [
				{ id: "r1", values: { gene: "BRCA1", payload: "=CMD|' /C calc'!A0", score: 0.99 } },
				{ id: "r2", values: { gene: "TP53", payload: "+SUM(A1:A2)", score: 0.95 } },
			],
		},
	});
	return { cwd, outsideDir, call, instanceId: opened.instanceId };
}

it("P0-4: writes .xlsx and .csv atomically to disk and verifies OOXML + formula neutralization on readback", async () => {
	const { call, instanceId } = await setupExportHarness();

	const xlsxRes = (await call("plugins.exportSidecarDataset", {
		instanceId,
		format: "xlsx",
		filename: "audit-report.xlsx",
	})) as PluginsExportSidecarDatasetResult;
	expect(xlsxRes).toMatchObject({ ok: true, filename: "audit-report.xlsx", truncated: false });
	expect(xlsxRes.savedPath).toContain(join("exports", "audit-report.xlsx"));

	const diskXlsx = await readFile(xlsxRes.savedPath);
	expect(diskXlsx.length).toBe(xlsxRes.bytes);
	const sheet = unzipStrings(diskXlsx).get("xl/worksheets/sheet1.xml") ?? "";
	expect(sheet).toContain("&apos;=CMD|&apos; /C calc&apos;!A0");
	expect(sheet).toContain("&apos;+SUM(A1:A2)");
	expect(sheet).not.toContain("<f>");

	const csvRes = (await call("plugins.exportSidecarDataset", {
		instanceId,
		format: "csv",
		outputPath: "reports/sub/out.csv",
	})) as PluginsExportSidecarDatasetResult;
	expect(csvRes.ok).toBe(true);
	expect(csvRes.savedPath).toContain(join("reports", "sub", "out.csv"));
	expect(await readFile(csvRes.savedPath, "utf8")).toContain("'=CMD|' /C calc'!A0");
});

it("P0-4: rejects traversal, outside workspace roots, reserved names, and symlink targets", async () => {
	const { cwd, outsideDir, call, instanceId } = await setupExportHarness();
	await mkdir(join(cwd, "exports"), { recursive: true });

	await expect(
		call("plugins.exportSidecarDataset", { instanceId, format: "xlsx", outputPath: "../outside/evil.xlsx" }),
	).rejects.toThrow(/escapes authorized workspace roots/u);
	await expect(
		call("plugins.exportSidecarDataset", {
			instanceId,
			format: "xlsx",
			outputPath: join(outsideDir, "evil.xlsx"),
		}),
	).rejects.toThrow(/escapes authorized workspace roots/u);
	await expect(
		call("plugins.exportSidecarDataset", { instanceId, format: "xlsx", filename: "CON.xlsx" }),
	).rejects.toThrow(/invalid or reserved/u);
	await expect(
		call("plugins.exportSidecarDataset", { instanceId, format: "xlsx", outputPath: "exports/CON/out.xlsx" }),
	).rejects.toThrow(/invalid or reserved/u);
	await expect(
		call("plugins.exportSidecarDataset", {
			instanceId,
			format: "xlsx",
			outputPath: "exports/../escape.xlsx",
		}),
	).rejects.toThrow(/traversal/u);
	if (process.platform !== "win32") {
		await expect(
			call("plugins.exportSidecarDataset", {
				instanceId,
				format: "xlsx",
				outputPath: "..\\..\\evil.xlsx",
			}),
		).rejects.toThrow(/backslashes/u);
	}

	const secretOutside = join(outsideDir, "target.xlsx");
	await writeFile(secretOutside, "untouched");
	if (trySymlinkFile(secretOutside, join(cwd, "exports", "sym.xlsx"))) {
		await expect(
			call("plugins.exportSidecarDataset", { instanceId, format: "xlsx", filename: "sym.xlsx" }),
		).rejects.toThrow(/symlink/iu);
		expect(await readFile(secretOutside, "utf8")).toBe("untouched");
	}
	symlinkSync(outsideDir, join(cwd, "linked-out"), process.platform === "win32" ? "junction" : "dir");
	await expect(
		call("plugins.exportSidecarDataset", {
			instanceId,
			format: "xlsx",
			outputPath: "linked-out/escaped.xlsx",
		}),
	).rejects.toThrow(/symlink|outside/iu);
});

it("P1-2: deduplicates concurrent SidecarSupervisor.open calls for the same scope", async () => {
	const root = await mkdtemp(join(tmpdir(), "drone-sup-race-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const sup = new SidecarSupervisor({ baseDataDir: join(root, "sidecars") });
	cleanups.push(() => sup.disposeAll());

	const results = await Promise.all(
		Array.from({ length: 5 }, () =>
			sup.open({ pluginKey: "builtin:compute", viewId: "dataset", cwd: root, sessionId: "race-sess" }),
		),
	);
	expect(new Set(results.map((r) => r.instanceId)).size).toBe(1);
	expect(sup.status()).toHaveLength(1);
});

it("P1-2: isolates uploaded reference PDFs per session/manuscript and supports >40-page windowed rendering", async () => {
	const root = await mkdtemp(join(tmpdir(), "drone-cit-iso-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const registry = new ArtifactAccessRegistry();
	const pdfB64 = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n").toString("base64");

	const makeEng = (instanceId: string, sessionId: string, title: string) => {
		const eng = new CitationsViewerEngine({
			instanceId,
			pluginKey: "builtin:literature",
			viewId: "citations",
			projectCwd: root,
			sessionId,
		});
		eng.loadAudit({ title, references: [{ key: "ref-1", title }] });
		return eng;
	};
	const upA = await saveUploadedReferencePdf(makeEng("inst-a", "sess-A", "Paper A"), registry, root, {
		refId: "ref-1",
		dataBase64: pdfB64,
	});
	const upB = await saveUploadedReferencePdf(makeEng("inst-b", "sess-B", "Paper B"), registry, root, {
		refId: "ref-1",
		dataBase64: pdfB64,
	});
	expect(upA.filePath).not.toBe(upB.filePath);
	expect(upA.filePath).toMatch(/^\.drone-citations-uploads\/s-[0-9a-f]{8}-m-[0-9a-f]{8}\/ref-1\.pdf$/u);
	expect(CITATIONS_UI_HELPERS_JS).toContain("renderWindow");
	expect(CITATIONS_UI_HELPERS_JS).not.toContain("Math.min(doc.numPages,40)");
});

it("P1-2: enforces column, cell, and byte export caps with explicit truncated flag and truncationNote", () => {
	const wideRow: Record<string, string> = {};
	for (let i = 0; i < 150; i++) wideRow[`c${i}`] = "val";
	const engine = new CuratedDatasetViewerEngine({
		instanceId: "cap-1",
		pluginKey: "builtin:compute",
		viewId: "dataset",
	});
	engine.openRun({ runId: "wide", rows: [{ id: "r1", values: wideRow }] });
	expect(engine.getState().columns).toHaveLength(128);
	const wideXlsx = engine.exportXlsxWithMeta();
	expect(wideXlsx.truncated).toBe(true);
	expect(wideXlsx.truncationNote).toContain("columns capped at 128/150");
	const wideCsv = engine.exportCsvWithMeta();
	expect(wideCsv.truncated).toBe(true);
	expect(wideCsv.truncationNote).toContain("columns capped at 128/150");

	const xlsxCapped = buildSafeXlsxWithMeta({
		columns: ["a", "b", "c"],
		rows: Array.from({ length: 30 }, (_, i) => ({ a: `r${i}`, b: "x".repeat(400), c: i })),
		maxColumns: 2,
		maxCells: 10,
	});
	expect(xlsxCapped.truncated).toBe(true);
	expect(xlsxCapped.truncationNote).toContain("columns capped at 2/3");
	expect(xlsxCapped.truncationNote).toContain("rows capped at 5/30");
	expect(unzipStrings(xlsxCapped.buffer).has("xl/worksheets/sheet1.xml")).toBe(true);

	const csvCapped = buildSafeCsvWithMeta({
		columns: ["a", "b"],
		rows: Array.from({ length: 100 }, (_, i) => ({ a: `row-${i}`, b: "y".repeat(200) })),
		maxBytes: 1_024,
	});
	expect(csvCapped.truncated).toBe(true);
	expect(csvCapped.truncationNote).toContain("output size capped");
	expect(csvCapped.bytes).toBeLessThanOrEqual(1_024);
});

it("P1-2: strictly requires pdfjs-dist >= 4.10 and rejects CVE 3.x and 4.0-4.9 versions", () => {
	for (const bad of ["3.4.120", "3.11.174", "4.0.379", "4.9.155", "unknown"]) {
		expect(isSupportedPdfjsVersion(bad)).toBe(false);
	}
	for (const good of ["4.10.38", "5.0.0", "6.5.438"]) {
		expect(isSupportedPdfjsVersion(good)).toBe(true);
	}
});

it("P1-2: drains external sidecar stdout >64KB without deadlocking and enforces upstream proxy fetch timeout", async () => {
	const root = await mkdtemp(join(tmpdir(), "drone-ext-robust-"));
	const dataDir = join(root, "data");
	await mkdir(dataDir, { recursive: true });
	cleanups.push(() => rm(root, { recursive: true, force: true }));

	await writeFile(
		join(root, "noisy-sidecar.mjs"),
		[
			'import { writeFileSync } from "node:fs";',
			'import { createServer } from "node:http";',
			'import { join } from "node:path";',
			'for (let i = 0; i < 200; i++) process.stdout.write("X".repeat(1024) + "\\n");',
			"const srv = createServer((req, res) => {",
			'  if (req.url === "/hang") return;',
			'  res.writeHead(200, { "content-type": "application/json" });',
			"  res.end(JSON.stringify({ ok: true }));",
			"});",
			'srv.listen(0, "127.0.0.1", () => {',
			"  const { port } = srv.address();",
			'  writeFileSync(join(process.env.PLUGIN_DATA, "server_info.json"), JSON.stringify({ host: "127.0.0.1", port, pid: process.pid, token: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN }));',
			"});",
		].join("\n"),
	);
	const runner = new ExternalSidecarRunner({
		registration: {
			viewId: "citations",
			pluginKey: "local:noisy",
			packageRoot: root,
			entrypoint: "noisy-sidecar.mjs",
		},
		dataDir,
		conversationId: "conv-noisy",
	});
	cleanups.push(() => runner.stop(300));
	const info = await runner.start();

	const proxyServer = createServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			void proxyExternalSidecarRequest(info, req, res, {
				nonce: "test-nonce",
				csrfToken: "csrf-1",
				rawBody: Buffer.concat(chunks),
				timeoutMs: 120,
			}).catch((err: { code?: string; message?: string }) => {
				res.writeHead(err.code === "TIMEOUT" ? 504 : 502, { "content-type": "application/json" });
				res.end(JSON.stringify({ errorCode: err.code, error: err.message }));
			});
		});
	});
	await new Promise<void>((ok) => proxyServer.listen(0, "127.0.0.1", ok));
	cleanups.push(() => new Promise<void>((ok) => proxyServer.close(() => ok())));
	const proxyPort = (proxyServer.address() as AddressInfo).port;

	expect((await fetch(`http://127.0.0.1:${proxyPort}/ok`)).status).toBe(200);
	const postResp = await fetch(`http://127.0.0.1:${proxyPort}/ok`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ ping: 1 }),
	});
	expect(postResp.status).toBe(200);
	const hangResp = await fetch(`http://127.0.0.1:${proxyPort}/hang`);
	expect(hangResp.status).toBe(504);
	expect(await hangResp.json()).toMatchObject({ errorCode: "TIMEOUT" });
});
