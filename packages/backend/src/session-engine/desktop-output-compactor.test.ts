import { limitMcpContent } from "@earendil-works/pi-mcp";
import { hasExplicitDesktopControlIntent } from "@gyoungwe/drone-harness";
import { expect, it } from "vitest";
import {
	applyDesktopSnapshotDefaults,
	DesktopOutputCompactor,
	MAX_COMPACT_CHARS,
	MAX_COMPACT_NODES,
	parseAndFilterDesktopApps,
} from "./desktop-output-compactor";
import { handleManagedDesktopToolResult } from "./mcp-managed-desktop";

function firstText(res: ReturnType<DesktopOutputCompactor["compactToolResult"]>): string {
	const block = res?.content[0];
	return block && block.type === "text" ? block.text : "";
}

function makeCalculatorSnapshot(snapshotId: string, displayValue: string) {
	const buttons = "AC,+/-,%,÷,7,8,9,×,4,5,6,-,1,2,3,+,0,.,=".split(",");
	return JSON.stringify({
		ok: true,
		command: "snapshot",
		data: {
			snapshot_id: snapshotId,
			app: "Calculator",
			window: { id: "win-calc-1", title: "Calculator", bounds: { x: 100, y: 100, w: 320, h: 480 } },
			tree: {
				ref_id: `@${snapshotId}:e1`,
				role: "window",
				title: "Calculator",
				states: ["enabled", "visible"],
				bounds: { x: 100, y: 100, w: 320, h: 480 },
				children: [
					{
						ref_id: `@${snapshotId}:e2`,
						role: "static_text",
						name: "Display",
						value: displayValue,
						states: ["enabled", "focused", "visible"],
						bounds: { x: 110, y: 120, w: 300, h: 60 },
						children: [],
					},
					...buttons.map((b, idx) => ({
						ref_id: `@${snapshotId}:e${idx + 3}`,
						role: "button",
						title: b,
						states: ["enabled", "focusable", "visible"],
						bounds: { x: 110 + (idx % 4) * 70, y: 200 + Math.floor(idx / 4) * 55, w: 64, h: 48 },
						children: [],
					})),
				],
			},
		},
	});
}

function makeFinderSnapshot(snapshotId: string) {
	const rows = Array.from({ length: 28 }, (_, idx) => ({
		...(idx === 27 ? { ref: `@${snapshotId}:e${idx + 10}` } : { ref_id: `@${snapshotId}:e${idx + 10}` }),
		role: "row",
		title: `experiment-sample-${idx + 1}.csv`,
		states: idx === 0 ? ["enabled", "selected", "visible", "selectable"] : ["enabled", "visible"],
		bounds: { x: 240, y: 120 + idx * 24, w: 680, h: 22 },
		metadata: { axSubrole: "AXOutlineRow", disclosed: false, index: idx },
		children: [],
	}));
	return JSON.stringify({
		ok: true,
		command: "snapshot",
		data: {
			snapshot_id: snapshotId,
			app: "Finder",
			window: { id: "win-finder-1", title: "Documents" },
			tree: {
				ref_id: `@${snapshotId}:e1`,
				role: "window",
				title: "Documents",
				states: ["enabled", "visible"],
				bounds: { x: 40, y: 40, w: 1024, h: 720 },
				children: rows,
			},
		},
	});
}

it("injects Electron-safe defaults on desktop_snapshot while respecting explicit caller parameters", () => {
	const emptyInput: Record<string, unknown> = { app: "Visual Studio Code" };
	applyDesktopSnapshotDefaults("mcp__agent_desktop__desktop_snapshot", emptyInput);
	expect(emptyInput).toEqual({
		app: "Visual Studio Code",
		timeout_ms: 12_000,
		compact: true,
		max_depth: 8,
	});

	const lowTimeout: Record<string, unknown> = { app: "Slack", timeout_ms: 3_000 };
	applyDesktopSnapshotDefaults("mcp__agent-desktop__snapshot", lowTimeout);
	expect(lowTimeout.timeout_ms).toBe(12_000);

	const explicit: Record<string, unknown> = {
		app: "Finder",
		timeout_ms: 20_000,
		compact: false,
		max_depth: 4,
	};
	applyDesktopSnapshotDefaults("mcp__agent_desktop__desktop_snapshot", explicit);
	expect(explicit).toEqual({ app: "Finder", timeout_ms: 20_000, compact: false, max_depth: 4 });

	const nonSnapshot: Record<string, unknown> = { app: "Finder" };
	applyDesktopSnapshotDefaults("mcp__agent_desktop__desktop_click", nonSnapshot);
	expect(nonSnapshot).toEqual({ app: "Finder" });
});

it("filters background presentation and Helper/WebKit/XPC processes in desktop_list_apps and shrinks output", () => {
	const compactor = new DesktopOutputCompactor();
	const rawApps = JSON.stringify({
		ok: true,
		command: "list-apps",
		data: [
			{ name: "Finder", bundle_id: "com.apple.finder", pid: 401, presentation: "foreground" },
			{ name: "Calculator", bundle_id: "com.apple.calculator", pid: 512, presentation: "foreground" },
			{ name: "easytier-gui", bundle_id: "com.easytier.gui", pid: 976, presentation: "foreground" },
			{ name: "Raycast", bundle_id: "com.raycast.macos", pid: 610, presentation: "accessory" },
			{ name: "WindowServerDaemon", bundle_id: "com.apple.daemon", pid: 901, presentation: "background" },
			{ name: "SystemAgent", bundle_id: "com.apple.sysagent", pid: 902, presentation: "prohibited" },
			{ name: "cfprefsd", pid: 903 },
			{ name: "ControlCenterUIAgent", bundle_id: "com.apple.controlcenter.uiagent", pid: 904 },
			{ name: "CoreLocationAgent", bundle_id: "com.apple.locationd.agent", pid: 905 },
			{ name: "Google Chrome Helper (Renderer)", bundle_id: "com.google.Chrome.helper", pid: 1001 },
			{ name: "Google Chrome Helper (GPU)", bundle_id: "com.google.Chrome.helper", pid: 1002 },
			{ name: "Electron Helper (Plugin)", bundle_id: "com.electron.helper", pid: 1003 },
			{ name: "Safari Networking", bundle_id: "com.apple.WebKit.Networking", pid: 1004 },
			{ name: "com.apple.WebKit.WebContent", bundle_id: "com.apple.WebKit.WebContent", pid: 1005 },
			{ name: "CoreServicesXPCService", bundle_id: "com.apple.XPCService.foo", pid: 1006 },
			{ name: "Active Helper Window", bundle_id: "com.demo.helper", pid: 1007, is_active: true },
		],
	});
	const parsed = parseAndFilterDesktopApps(rawApps);
	expect(parsed?.filteredCount).toBe(11);
	expect(parsed?.apps.map((a) => a.name)).toEqual([
		"Finder",
		"Calculator",
		"easytier-gui",
		"Raycast",
		"Active Helper Window",
	]);

	const res = compactor.compactToolResult("mcp__agent_desktop__desktop_list_apps", {
		isError: false,
		content: [{ type: "text", text: rawApps }],
	});
	const text = firstText(res);
	expect(text).toContain("已过滤 11 个后台辅助进程，共 5 个可用应用");
	expect(text).toContain("- easytier-gui (com.easytier.gui) [pid=976]");
	expect(text).not.toContain("cfprefsd");
	expect(text).not.toContain("ControlCenterUIAgent");
	expect(text).not.toContain("WindowServerDaemon");
	expect(text).not.toContain("SystemAgent");
	expect(text).not.toContain("Google Chrome Helper");
	expect(text.length).toBeLessThan(rawApps.length * 0.4);
});

it("compresses real ref_id+states snapshots by >=65% while preserving 100% of @snapshotID:eN refs and emitting incremental treeDiff", () => {
	const compactor = new DesktopOutputCompactor();
	const calc1 = makeCalculatorSnapshot("s3gkg32b4kizxa", "0");
	const res1 = compactor.compactToolResult(
		"mcp__agent_desktop__desktop_snapshot",
		{ isError: false, content: [{ type: "text", text: calc1 }] },
		{ app: "Calculator" },
	);
	const text1 = firstText(res1);
	expect(text1.length).toBeLessThanOrEqual(calc1.length * 0.35);
	for (let i = 1; i <= 21; i += 1) expect(text1).toContain(`@s3gkg32b4kizxa:e${i} `);
	expect(text1).toContain('@s3gkg32b4kizxa:e7 button "7" [enabled]');
	expect(text1).toContain('@s3gkg32b4kizxa:e2 static_text "Display" val="0" [enabled,focused]');
	expect(text1).not.toContain("visible");
	expect(text1).not.toContain("focusable");

	const calc2 = makeCalculatorSnapshot("s3gkg32b4kizxb", "7");
	const res2 = compactor.compactToolResult(
		"mcp__agent_desktop__desktop_snapshot",
		{ isError: false, content: [{ type: "text", text: calc2 }] },
		{ app: "Calculator" },
	);
	const text2 = firstText(res2);
	expect(text2).toContain(
		"snapshot=s3gkg32b4kizxb (diff vs s3gkg32b4kizxa: +0 added, ~1 changed, -0 removed)",
	);
	expect(text2).toContain('~   @s3gkg32b4kizxb:e2 static_text "Display" val="7" [enabled,focused]');
	expect(text2.length).toBeLessThan(text1.length);

	const finderRaw = makeFinderSnapshot("f1");
	const finderRes = compactor.compactToolResult(
		"mcp__agent_desktop__desktop_snapshot",
		{ isError: false, content: [{ type: "text", text: finderRaw }] },
		{ app: "Finder" },
	);
	const finderText = firstText(finderRes);
	expect(finderText.length).toBeLessThanOrEqual(finderRaw.length * 0.35);
	expect(finderText).toContain("@f1:e1 ");
	for (let i = 10; i <= 37; i += 1) expect(finderText).toContain(`@f1:e${i} `);
	expect(finderText).toContain('@f1:e10 row "experiment-sample-1.csv" [enabled,selected]');

	compactor.clear();
	const resAfterClear = compactor.compactToolResult(
		"mcp__agent_desktop__desktop_snapshot",
		{ isError: false, content: [{ type: "text", text: calc2 }] },
		{ app: "Calculator" },
	);
	expect(firstText(resAfterClear)).not.toContain("diff vs");
});

it("safely passes through non-JSON, error envelopes, and isError tool results untouched", () => {
	const compactor = new DesktopOutputCompactor();
	expect(
		compactor.compactToolResult("mcp__agent_desktop__desktop_snapshot", {
			isError: false,
			content: [{ type: "text", text: "plain non-json output" }],
		}),
	).toBeUndefined();
	expect(
		compactor.compactToolResult("mcp__agent_desktop__desktop_list_apps", {
			isError: false,
			content: [{ type: "text", text: "{broken json" }],
		}),
	).toBeUndefined();
	expect(
		compactor.compactToolResult("mcp__agent_desktop__desktop_snapshot", {
			isError: true,
			content: [{ type: "text", text: makeCalculatorSnapshot("s1", "0") }],
		}),
	).toBeUndefined();
});

it("recovers full untruncated JSON from event.structuredContent after real Pi SDK limitMcpContent >20KiB truncation", async () => {
	const rows = Array.from({ length: 160 }, (_, idx) => ({
		ref_id: `@bigsnap:e${idx + 2}`,
		role: "row",
		title: `dataset-replicate-sample-${idx + 1}.fastq.gz`,
		states: ["enabled", "visible"],
		bounds: { x: 100, y: idx * 20, w: 600, h: 18 },
		children: [],
	}));
	const bigJson = JSON.stringify({
		ok: true,
		command: "snapshot",
		data: {
			snapshot_id: "bigsnap",
			app: "Finder",
			window: { id: "win-big", title: "Fastq" },
			tree: { ref_id: "@bigsnap:e1", role: "window", title: "Fastq", children: rows },
		},
	});
	expect(Buffer.byteLength(bigJson, "utf8")).toBeGreaterThan(25 * 1024);
	const limited = await limitMcpContent(
		[{ type: "text", text: bigJson }],
		async () => "/tmp/pi-mcp-full.txt",
	);
	const truncatedText = (limited.content[0] as { text: string }).text;
	expect(truncatedText.length).toBeLessThan(bigJson.length);
	expect(() => JSON.parse(truncatedText)).toThrow();

	const compactor = new DesktopOutputCompactor();
	const out = handleManagedDesktopToolResult(
		{
			toolName: "mcp__agent_desktop__desktop_snapshot",
			input: { app: "Finder" },
			content: limited.content,
			structuredContent: { content: [{ type: "text", text: bigJson }] },
			isError: false,
		},
		compactor,
	);
	expect(out).toBeDefined();
	const text = firstText(out as ReturnType<DesktopOutputCompactor["compactToolResult"]>);
	expect(text).toContain("snapshot=bigsnap");
	expect(text).toContain('@bigsnap:e161 row "dataset-replicate-sample-160.fastq.gz" [enabled]');
	expect(text.length).toBeLessThanOrEqual(MAX_COMPACT_CHARS);
});

it("collapses unlabeled wrapper containers and caps 2000+ node Electron snapshots to <=18,000 chars and <=600 nodes", () => {
	const items = Array.from({ length: 2_200 }, (_, idx) => ({
		role: "group",
		children: [
			{
				role: "generic",
				children: [
					{
						ref_id: `@elec1:e${idx + 2}`,
						role: "button",
						title: `Electron Action Item Number ${idx + 1}`,
						states: ["enabled", "visible"],
						children: [],
					},
				],
			},
		],
	}));
	const raw = JSON.stringify({
		ok: true,
		data: {
			snapshot_id: "elec1",
			app: "Antigravity",
			window: { id: "w-e1", title: "Workspace" },
			tree: { ref_id: "@elec1:e1", role: "window", title: "Workspace", children: items },
		},
	});
	const compactor = new DesktopOutputCompactor();
	const res = compactor.compactToolResult(
		"mcp__agent_desktop__desktop_snapshot",
		{ isError: false, content: [{ type: "text", text: raw }] },
		{ app: "Antigravity" },
	);
	const text = firstText(res);
	expect(text.length).toBeLessThanOrEqual(MAX_COMPACT_CHARS);
	expect(text).not.toContain("group");
	expect(text).not.toContain("generic");
	expect(text).toMatch(
		/\[truncated: shown \d+\/2201 nodes; narrow with desktop_find or max_depth\/interactive_only\]/u,
	);
	const nodeLines = text.split("\n").filter((l) => l.includes("@elec1:e"));
	expect(nodeLines.length).toBeLessThanOrEqual(MAX_COMPACT_NODES);
});

it("emits compact semantic treeDiff (<500 chars) on cold-start Calculator when inserted scrollarea shifts all 25 button refs", () => {
	const buttons = Array.from({ length: 25 }, (_, i) => `Btn${i + 1}`);
	const frame1 = JSON.stringify({
		ok: true,
		data: {
			snapshot_id: "c1",
			app: "Calculator",
			window: { id: "w-calc", title: "Calculator" },
			tree: {
				ref_id: "@c1:e1",
				role: "window",
				title: "Calculator",
				children: [
					{ ref_id: "@c1:e2", role: "static_text", name: "Display", value: "0", states: ["enabled"] },
					...buttons.map((b, i) => ({
						ref_id: `@c1:e${i + 3}`,
						role: "button",
						title: b,
						states: ["enabled"],
					})),
				],
			},
		},
	});
	const frame2 = JSON.stringify({
		ok: true,
		data: {
			snapshot_id: "c2",
			app: "Calculator",
			window: { id: "w-calc", title: "Calculator" },
			tree: {
				ref_id: "@c2:e1",
				role: "window",
				title: "Calculator",
				children: [
					{ ref_id: "@c2:e2", role: "scrollarea", title: "History", states: ["enabled"] },
					{ ref_id: "@c2:e3", role: "static_text", name: "Display", value: "12", states: ["enabled"] },
					...buttons.map((b, i) => ({
						ref_id: `@c2:e${i + 4}`,
						role: "button",
						title: b,
						states: ["enabled"],
					})),
				],
			},
		},
	});
	const compactor = new DesktopOutputCompactor();
	compactor.compactToolResult(
		"mcp__agent_desktop__desktop_snapshot",
		{ isError: false, content: [{ type: "text", text: frame1 }] },
		{ app: "Calculator" },
	);
	const text2 = firstText(
		compactor.compactToolResult(
			"mcp__agent_desktop__desktop_snapshot",
			{ isError: false, content: [{ type: "text", text: frame2 }] },
			{ app: "Calculator" },
		),
	);
	expect(text2).toContain(
		"snapshot=c2 (diff vs c1: +1 added, ~1 changed, -0 removed; refs shifted, use @c2:*)",
	);
	expect(text2).toContain('+   @c2:e2 scrollarea "History" [enabled]');
	expect(text2).toContain('~   @c2:e3 static_text "Display" val="12" [enabled]');
	expect(text2.length).toBeLessThan(500);
});

it("matches Excel/WeChat/微信/Finder/访达 in raw desktop control intent without false positives on Notion", () => {
	for (const p of ["打开 Excel 表格", "帮我操作微信窗口", "控制 WeChat", "查看 Finder", "在访达里点开"]) {
		expect(hasExplicitDesktopControlIntent(p)).toBe(true);
	}
	expect(hasExplicitDesktopControlIntent("查询 Notion 里的笔记")).toBe(false);
});
