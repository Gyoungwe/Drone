import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent, SessionMessage } from "@drone/shared";
import { afterEach, expect, it } from "vitest";
import { mapSessionMessages, toolStep } from "./conversation-trace";
import { bridgeBackendEvents } from "./events-bridge";
import { formatToolArgsSummary } from "./trace-detail";
import type { DroneEvent } from "./types";

const tempDirs: string[] = [];
function makeTmpDir(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "drone-inline-img-")));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runStreamShowImage(dir: string, fig1: string, fig2: string): DroneEvent[] {
	let emitSession: ((sessionId: string, event: SessionEvent) => void) | undefined;
	const emitted: DroneEvent[] = [];
	const stop = bridgeBackendEvents(
		{
			sessions: {
				onEvent: (fn: (sessionId: string, event: SessionEvent) => void) => {
					emitSession = fn;
					return () => undefined;
				},
				registry: { get: (id: string) => (id === "s1" ? { cwd: dir } : undefined) },
			} as never,
		},
		(ev) => emitted.push(ev),
	);
	emitSession?.("s1", { type: "agent_start" } as SessionEvent);
	emitSession?.("s1", {
		type: "tool_execution_start",
		toolCallId: "tc-1",
		toolName: "show_image",
		args: { paths: ["fig1.png", "fig2.jpg"] },
	} as SessionEvent);
	emitSession?.("s1", {
		type: "tool_execution_end",
		toolCallId: "tc-1",
		toolName: "show_image",
		isError: false,
		result: {
			details: {
				attachedPaths: [fig1, fig2, fig1],
				images: [{ mimeType: "image/png", data: "BASE64_SHOULD_NOT_LEAK" }],
			},
		},
	} as SessionEvent);
	emitSession?.("s1", { type: "agent_end", messages: [], willRetry: false } as SessionEvent);
	stop();
	return emitted;
}

it("streams show_image attachedPaths and args fallback on stream_delta.images without base64", () => {
	const dir = makeTmpDir();
	const fig1 = join(dir, "fig1.png");
	const fig2 = join(dir, "fig2.jpg");
	writeFileSync(fig1, "stub");
	writeFileSync(fig2, "stub");

	const emitted = runStreamShowImage(dir, fig1, fig2);
	const imgDeltas = emitted.filter(
		(ev): ev is Extract<DroneEvent, { type: "stream_delta" }> =>
			ev.type === "stream_delta" && Boolean(ev.images?.length),
	);
	expect(imgDeltas.length).toBeGreaterThanOrEqual(2);
	const first = imgDeltas[0]?.images ?? [];
	expect(first).toHaveLength(2);
	expect(first[0]).toMatchObject({
		path: fig1,
		relativePath: "fig1.png",
		mimeType: "image/png",
		source: "show_image",
		exists: true,
		toolCallId: "tc-1",
	});
	expect(first[1]).toMatchObject({
		path: fig2,
		relativePath: "fig2.jpg",
		mimeType: "image/jpeg",
		source: "show_image",
		exists: true,
	});
	expect(JSON.stringify(first)).not.toContain("BASE64_SHOULD_NOT_LEAK");
	expect(imgDeltas.find((ev) => ev.done === true)?.images).toHaveLength(2);
});

it("replays both show_image tool results and role=image records onto assistant ChatMessage.images", () => {
	const dir = makeTmpDir();
	const figA = join(dir, "a.png");
	const figB = join(dir, "b.webp");
	writeFileSync(figA, "stub");

	const raw: SessionMessage[] = [
		{ role: "user", text: "给我看图", thinking: "", tools: [], images: [], timestamp: 100 },
		{
			role: "assistant",
			text: "",
			thinking: "",
			tools: [
				{
					id: "call-img",
					name: "show_image",
					args: JSON.stringify({ paths: [figA] }),
					output: "ok",
					isError: false,
					details: { paths: [figA] },
				},
			],
			images: [],
			timestamp: 101,
		},
		{
			role: "image",
			images: [
				{ data: "IGNORED_BASE64", mimeType: "image/png" },
				{ data: "IGNORED_BASE64_2", mimeType: "image/webp" },
			],
			paths: [figA, figB],
			timestamp: 102,
		},
		{
			role: "assistant",
			text: "请查看这两张图。",
			thinking: "",
			tools: [],
			images: [],
			timestamp: 103,
		},
	];

	const rows = mapSessionMessages(raw, undefined, { sessionId: "s-replay", cwd: dir });
	const assistant = rows.find((r) => r.role === "assistant");
	expect(assistant?.images).toHaveLength(2);
	expect(assistant?.images?.[0]).toMatchObject({
		path: figA,
		relativePath: "a.png",
		mimeType: "image/png",
		source: "show_image",
		exists: true,
	});
	expect(assistant?.images?.[1]).toMatchObject({
		path: figB,
		relativePath: "b.webp",
		mimeType: "image/webp",
		source: "show_image",
		exists: false,
	});
	expect(JSON.stringify(assistant?.images)).not.toContain("IGNORED_BASE64");
});

it("formats show_image trace label and array paths summary", () => {
	const step = toolStep("tc-show", "show_image", "done", undefined, {
		paths: ["figs/fig1.png", "figs/fig2.png", "figs/fig3.png", "figs/fig4.png"],
	});
	expect(step.label).toBe("展示图片");
	expect(step.detail).toBe("fig1.png 等 4 张");
	expect(formatToolArgsSummary("show_image", { path: "/tmp/single.png" })).toBe("single.png");
});

it("parses JSON-stringified tool.args during history replay when details are absent or titles are set", () => {
	const dir = makeTmpDir();
	const fig = join(dir, "hist.png");
	writeFileSync(fig, "stub");

	const raw: SessionMessage[] = [
		{ role: "user", text: "展示历史图", thinking: "", tools: [], images: [], timestamp: 10 },
		{
			role: "assistant",
			text: "已展示。",
			thinking: "",
			tools: [
				{
					id: "call-str-args",
					name: "show_image",
					args: JSON.stringify({ paths: ["hist.png"], titles: ["自定义标题"] }),
					output: "ok",
					isError: false,
				},
			],
			images: [],
			timestamp: 11,
		},
	];

	const rows = mapSessionMessages(raw, undefined, { sessionId: "s-str", cwd: dir });
	const assistant = rows.find((r) => r.role === "assistant");
	expect(assistant?.images).toHaveLength(1);
	expect(assistant?.images?.[0]).toMatchObject({
		path: fig,
		relativePath: "hist.png",
		title: "自定义标题",
		mimeType: "image/png",
		exists: true,
	});
});
