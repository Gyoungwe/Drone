import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { inflateRawSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { SidecarSupervisor } from "../supervisor";
import { CuratedDatasetViewerEngine } from "./dataset";
import { buildSafeXlsx } from "./dataset-xlsx-export";
import {
	createLoopbackProxyInvoker,
	createSupervisorBridgeInvoker,
	parseViewerCliArg,
	runViewersMcpStdio,
	runViewersMcpStdioFromEnv,
} from "./viewers-mcp-stdio";

const tmpDirs: string[] = [];
const supervisors: SidecarSupervisor[] = [];

function makeWorkspace(): string {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "drone-xlsx-stdio-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (supervisors.length) {
		const s = supervisors.pop();
		if (s) await s.disposeAll();
	}
	while (tmpDirs.length) {
		const d = tmpDirs.pop();
		if (d) fs.rmSync(d, { recursive: true, force: true });
	}
});

function extractZipEntries(zip: Buffer): Map<string, string> {
	expect(zip.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
	const eocdIdx = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
	expect(eocdIdx).toBeGreaterThan(0);
	const totalEntries = zip.readUInt16LE(eocdIdx + 10);
	let offset = zip.readUInt32LE(eocdIdx + 16);
	const files = new Map<string, string>();
	for (let i = 0; i < totalEntries; i++) {
		expect(zip.readUInt32LE(offset)).toBe(0x02014b50);
		const method = zip.readUInt16LE(offset + 10);
		const compSize = zip.readUInt32LE(offset + 20);
		const nameLen = zip.readUInt16LE(offset + 28);
		const extraLen = zip.readUInt16LE(offset + 30);
		const commentLen = zip.readUInt16LE(offset + 32);
		const localOff = zip.readUInt32LE(offset + 42);
		const name = zip.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
		offset += 46 + nameLen + extraLen + commentLen;
		expect(zip.readUInt32LE(localOff)).toBe(0x04034b50);
		const dataStart = localOff + 30 + zip.readUInt16LE(localOff + 26) + zip.readUInt16LE(localOff + 28);
		const comp = zip.subarray(dataStart, dataStart + compSize);
		files.set(name, (method === 8 ? inflateRawSync(comp) : comp).toString("utf8"));
	}
	return files;
}

async function runStdioSession(
	viewer: "citations" | "dataset",
	invoke: Parameters<typeof runViewersMcpStdio>[0]["invoke"],
	lines: readonly string[],
) {
	const input = new PassThrough();
	const output = new PassThrough();
	const chunks: string[] = [];
	output.on("data", (c) => chunks.push(String(c)));
	const done = runViewersMcpStdio({ viewer, invoke, input, output });
	for (const line of lines) input.write(`${line}\n`);
	input.end();
	await done;
	return chunks
		.join("")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as Record<string, unknown>);
}

const resAt = <T>(arr: readonly Record<string, unknown>[], idx: number) => (arr[idx]?.result ?? {}) as T;
const errAt = (arr: readonly Record<string, unknown>[], idx: number) =>
	(arr[idx]?.error ?? {}) as { code?: number };

it("xlsx export produces valid ZIP/OOXML structure, preserves data, and neutralizes formula injection", () => {
	const buf = buildSafeXlsx({
		columns: ["gene", "formula", "score", "valid"],
		columnLabels: { gene: "Gene & Symbol", score: "Score > 0" },
		sheetName: "Audit:Sheet/1",
		rows: [
			{ gene: "BRCA1", formula: "=CMD|' /C calc'!A0", score: 42.5, valid: true },
			{ gene: "TP53", formula: "+SUM(A1:A2)", score: -3, valid: false },
			{ gene: "EGFR", formula: "-2+3", score: null, valid: null },
			{ gene: "MYC", formula: "@HYPERLINK()", score: 0, valid: true },
			{ gene: "KRAS", formula: "\t=1+1", score: 1, valid: true },
		],
	});
	const entries = extractZipEntries(buf);
	for (const part of [
		"[Content_Types].xml",
		"_rels/.rels",
		"xl/workbook.xml",
		"xl/_rels/workbook.xml.rels",
		"xl/worksheets/sheet1.xml",
	]) {
		expect(entries.has(part)).toBe(true);
	}
	const sheet = entries.get("xl/worksheets/sheet1.xml") ?? "";
	expect(sheet).toContain("Gene &amp; Symbol");
	expect(sheet).toContain("Score &gt; 0");
	expect(sheet).toContain(
		't="inlineStr"><is><t xml:space="preserve">&apos;=CMD|&apos; /C calc&apos;!A0</t></is>',
	);
	expect(sheet).toContain("&apos;+SUM(A1:A2)");
	expect(sheet).toContain("&apos;-2+3");
	expect(sheet).toContain("&apos;@HYPERLINK()");
	expect(sheet).toContain("&apos;\t=1+1");
	expect(sheet).toContain("<v>42.5</v>");
	expect(sheet).toContain('t="b"><v>1</v>');
	expect(sheet).not.toContain("<f>");
	expect(entries.get("xl/workbook.xml")).toContain('name="Audit_Sheet_1"');

	// Adversarial XML 1.0 control chars, lone surrogates, reserved sheet name, zero-width formula & prototype keys
	const advBuf = buildSafeXlsx({
		columns: ["toString", "zw", "mq"],
		columnLabels: {},
		sheetName: "'History\u0000\u0007'",
		rows: [{ zw: "\u200B=1+1", mq: '""=2+2' }],
	});
	const advEntries = extractZipEntries(advBuf);
	expect(advEntries.get("xl/workbook.xml")).toContain('name="History_"');
	expect(advEntries.get("xl/workbook.xml")).not.toContain("\u0000");
	const advSheet = advEntries.get("xl/worksheets/sheet1.xml") ?? "";
	expect(advSheet).not.toContain("[native code]");
	expect(advSheet).toContain("&apos;\u200B=1+1");
	expect(advSheet).toContain("&apos;&quot;&quot;=2+2");
});

it("respects columnOrder and hiddenColumns during engine.exportXlsx()", () => {
	const engine = new CuratedDatasetViewerEngine({
		instanceId: "xlsx-1",
		pluginKey: "builtin:compute",
		viewId: "dataset",
		projectCwd: makeWorkspace(),
	});
	engine.openRun({
		runId: "r-xlsx",
		columns: ["a", "b", "c"],
		rows: [{ id: "1", values: { a: "vA", b: "=EVIL()", c: "vC" } }],
	});
	engine.setView({ columnOrder: ["c", "a"], hiddenColumns: ["b"] });
	const sheet = extractZipEntries(engine.exportXlsx()).get("xl/worksheets/sheet1.xml") ?? "";
	expect(sheet.indexOf(">c</t>")).toBeLessThan(sheet.indexOf(">a</t>"));
	expect(sheet).not.toContain("EVIL");
});

it("stdio bridge parses --viewer CLI args and handles Citations MCP JSON-RPC round-trip", async () => {
	expect(parseViewerCliArg(["--viewer=citations"])).toBe("citations");
	expect(parseViewerCliArg(["--viewer", "dataset"])).toBe("dataset");
	expect(() => parseViewerCliArg(["--viewer=unknown"])).toThrow(/Invalid or missing --viewer/u);
	expect(() => parseViewerCliArg(["citations"])).toThrow(/Invalid or missing --viewer/u);

	const root = makeWorkspace();
	const supervisor = new SidecarSupervisor({ baseDataDir: path.join(root, ".sidecars") });
	supervisors.push(supervisor);

	const citRes = await runStdioSession(
		"citations",
		createSupervisorBridgeInvoker(supervisor, { viewer: "citations", cwd: root }),
		[
			JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
			JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
			JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
			JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
			JSON.stringify({
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: {
					name: "load_audit",
					arguments: { title: "Stdio Audit", claims: [{ claimText: "Claim A", verdict: "supported" }] },
				},
			}),
			JSON.stringify({
				jsonrpc: "2.0",
				id: 5,
				method: "tools/call",
				params: { name: "citations_get_state", arguments: {} },
			}),
			JSON.stringify({ jsonrpc: "2.0", id: 6, method: "unknown/method" }),
			JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "nope" } }),
			"{not valid json",
			'{"__proto__":{"polluted":true},"jsonrpc":"2.0","id":8,"method":"ping"}',
			'{"jsonrpc":"2.0","id":9}',
		],
	);
	expect(citRes).toHaveLength(10);
	expect(resAt<{ serverInfo: { name: string } }>(citRes, 0).serverInfo.name).toBe("citations_viewer_mcp");
	expect(resAt<{ tools: { name: string }[] }>(citRes, 2).tools.map((t) => t.name)).toEqual([
		"load_audit",
		"get_state",
	]);
	expect(resAt<{ structuredContent: { title: string } }>(citRes, 4).structuredContent.title).toBe(
		"Stdio Audit",
	);
	expect(errAt(citRes, 5).code).toBe(-32601);
	expect(errAt(citRes, 6).code).toBe(-32602);
	expect(errAt(citRes, 7).code).toBe(-32700);
	expect(errAt(citRes, 8).code).toBe(-32700);
	expect(errAt(citRes, 9).code).toBe(-32600);
});

it("handles Dataset MCP JSON-RPC round-trip over stdio via SidecarSupervisor", async () => {
	const root = makeWorkspace();
	const supervisor = new SidecarSupervisor({ baseDataDir: path.join(root, ".sidecars") });
	supervisors.push(supervisor);

	const dsRes = await runStdioSession(
		"dataset",
		createSupervisorBridgeInvoker(supervisor, { viewer: "dataset", cwd: root }),
		[
			JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
			JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
			JSON.stringify({
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: {
					name: "open_run",
					arguments: { runId: "stdio-ds", columns: ["k"], rows: [{ id: "r1", values: { k: "v1" } }] },
				},
			}),
			JSON.stringify({
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: { name: "get_progress", arguments: {} },
			}),
		],
	);
	expect(resAt<{ serverInfo: { name: string } }>(dsRes, 0).serverInfo.name).toBe("dataset_viewer");
	expect(resAt<{ tools: { name: string }[] }>(dsRes, 1).tools.map((t) => t.name)).toEqual([
		"open_run",
		"get_progress",
		"get_state",
		"update_run",
		"clear_run",
		"set_view",
	]);
	expect(
		resAt<{ structuredContent: { runId: string; live: { chip: string } } }>(dsRes, 3).structuredContent,
	).toMatchObject({
		runId: "stdio-ds",
		live: { chip: "Done" },
	});
});

it("connects via loopback SidecarSecurityProxy with ticket/CSRF/instance checks and rejects non-loopback URLs", async () => {
	expect(() =>
		createLoopbackProxyInvoker({
			baseUrl: "https://example.com",
			instanceId: "inst-1",
			csrfToken: "tok",
			bootstrapTicket: "tkt",
		}),
	).toThrow(/loopback http/u);
	expect(() =>
		createLoopbackProxyInvoker({
			baseUrl: "https://127.0.0.1:8080",
			instanceId: "inst-1",
			csrfToken: "tok",
			bootstrapTicket: "tkt",
		}),
	).toThrow(/loopback http/u);
	expect(() =>
		createLoopbackProxyInvoker({
			baseUrl: "http://127.0.0.1:8080",
			instanceId: "inst-1",
			csrfToken: "bad\r\ntok",
			bootstrapTicket: "tkt",
		}),
	).toThrow(/Invalid sidecar CSRF/u);

	const root = makeWorkspace();
	const supervisor = new SidecarSupervisor({ baseDataDir: path.join(root, ".sidecars") });
	supervisors.push(supervisor);

	const opened = await supervisor.open({ pluginKey: "builtin:compute", viewId: "dataset", cwd: root });
	await supervisor.action({
		instanceId: opened.instanceId,
		action: "open_run",
		payload: {
			runId: "proxy-run",
			columns: ["gene", "val"],
			rows: [
				{ id: "1", values: { gene: "BRCA1", val: 10 } },
				{ id: "2", values: { gene: "TP53", val: 25 } },
			],
		},
	});
	const ticketInfo = supervisor.issueBootstrapTicket(opened.instanceId);
	const invoker = createLoopbackProxyInvoker({
		baseUrl: opened.url ?? "",
		instanceId: opened.instanceId,
		csrfToken: ticketInfo.csrfToken,
		bootstrapTicket: ticketInfo.ticket,
	});

	expect((await invoker("get_state", {})).structuredContent).toMatchObject({ runId: "proxy-run" });
	expect((await invoker("get_progress", {})).structuredContent).toMatchObject({ runId: "proxy-run" });
	expect(
		((await invoker("set_view", { search: "TP53" })).structuredContent as { rows: unknown[] }).rows,
	).toHaveLength(1);
	expect((await invoker("update_run", { status: "ready", message: "All set" })).ok).toBe(true);
	const finalState = await supervisor.action({ instanceId: opened.instanceId, action: "get_state" });
	expect((finalState.data as { progress: { message?: string } }).progress.message).toBe("All set");
});

it("runViewersMcpStdioFromEnv launches loopback stdio bridge when explicitly invoked", async () => {
	const root = makeWorkspace();
	const supervisor = new SidecarSupervisor({ baseDataDir: path.join(root, ".sidecars") });
	supervisors.push(supervisor);

	const opened = await supervisor.open({ pluginKey: "builtin:compute", viewId: "dataset", cwd: root });
	await supervisor.action({
		instanceId: opened.instanceId,
		action: "open_run",
		payload: { runId: "env-stdio-run", columns: ["k"], rows: [{ id: "1", values: { k: "v" } }] },
	});
	const ticketInfo = supervisor.issueBootstrapTicket(opened.instanceId);
	const input = new PassThrough();
	const output = new PassThrough();
	const outChunks: string[] = [];
	output.on("data", (c) => outChunks.push(String(c)));
	const done = runViewersMcpStdioFromEnv(
		["--viewer=dataset"],
		{
			DRONE_SIDECAR_URL: opened.url ?? "",
			DRONE_SIDECAR_INSTANCE_ID: opened.instanceId,
			DRONE_SIDECAR_CSRF: ticketInfo.csrfToken,
			DRONE_SIDECAR_TICKET: ticketInfo.ticket,
		},
		{ input, output },
	);
	input.write(
		`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_progress", arguments: {} } })}\n`,
	);
	input.end();
	await done;
	const reply = JSON.parse(outChunks.join("").trim()) as {
		result: { structuredContent: { runId: string } };
	};
	expect(reply.result.structuredContent.runId).toBe("env-stdio-run");
});
