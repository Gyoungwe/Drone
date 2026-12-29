import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	ToolDefinition,
	ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import droneHarnessReadOnly from "../index.readonly.ts";
import { autoUnlockRoute, autoUnlockRouteAsync, isSlideDeckWorkspace } from "../router/auto-unlock.ts";
import { classifyEntry } from "../router/classify.ts";
import { toolEntries } from "../router/entries.ts";
import {
	makeSlideEditTool,
	makeSlideInspectTool,
	registerSlidesTools,
	SLIDE_EDIT_TOOL,
	SLIDE_INSPECT_TOOL,
	SLIDES_COMMAND_TOPIC,
	type SlidesCommandRequest,
} from "./index.ts";

function makeMockPi(initialActive: string[] = ["read", "bash"]) {
	const emitter = new EventEmitter();
	const registered: ToolDefinition[] = [];
	let active = [...initialActive];
	const appended: Array<{ type: string; data: unknown }> = [];

	const pi = {
		events: {
			emit: (topic: string, data: unknown) => emitter.emit(topic, data),
			on: (topic: string, fn: (data: unknown) => void) => {
				emitter.on(topic, fn);
				return () => {
					emitter.off(topic, fn);
				};
			},
		},
		registerTool: (def: ToolDefinition) => {
			registered.push(def);
		},
		getAllTools: (): ToolInfo[] =>
			registered.map((def) => ({
				name: def.name,
				description: def.description,
				exposure: def.exposure,
				namespace: def.namespace,
				sourceInfo: { path: "packages/harness", source: "drone-harness", scope: "user", origin: "top-level" },
			})) as unknown as ToolInfo[],
		getActiveTools: () => [...active],
		setActiveTools: (next: string[]) => {
			active = [...next];
		},
		appendEntry: (type: string, data: unknown) => {
			appended.push({ type, data });
		},
	} as unknown as ExtensionAPI;

	return { pi, registered, getActive: () => [...active], appended };
}

function makeMockCtx(cwd: string): ExtensionContext {
	return {
		cwd,
		ui: { setStatus: () => undefined, notify: () => undefined },
	} as unknown as ExtensionContext;
}

function makeMockToolCtx(cwd: string): ExtensionToolContext {
	return {
		cwd,
		ui: { setStatus: () => undefined, notify: () => undefined },
	} as unknown as ExtensionToolContext;
}

it("Turn-0 zero exposure: slide tools stay deferred in general sessions and auto-unlock on figures-presentation or slide deck cwd", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(resolve(tmpdir(), "drone-harness-slides-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const plainDir = join(root, "bio-analysis");
	const deckDir = join(root, "my-deck");
	await mkdir(plainDir, { recursive: true });
	await mkdir(join(deckDir, "svg_output"), { recursive: true });
	await writeFile(join(deckDir, "svg_output", "01_cover.svg"), "<svg/>", "utf8");

	const { pi, registered, getActive } = makeMockPi(["read", "bash"]);
	registerSlidesTools(pi);

	// Both tools are deferred and declared in domain.figures-presentation
	expect(registered.map((t) => t.name)).toEqual([SLIDE_INSPECT_TOOL, SLIDE_EDIT_TOOL]);
	for (const tool of registered) {
		expect(tool.exposure).toBe("deferred");
		expect(tool.namespace?.name).toBe("domain.figures-presentation");
	}
	const indexed = toolEntries(pi.getAllTools(), new Set()).map((e) => classifyEntry(e, {}));
	expect(indexed.find((e) => e.name === SLIDE_INSPECT_TOOL)?.domain).toBe("figures-presentation");
	expect(indexed.find((e) => e.name === SLIDE_EDIT_TOOL)?.domain).toBe("figures-presentation");

	// Turn-0 in a normal bioinformatics session: zero exposure
	autoUnlockRoute(
		pi,
		makeMockCtx(plainDir),
		indexed,
		[],
		{ domains: ["genomics"], expanded: false, details: { confidence: 0.95 } },
		"analyze RNA-seq differential expression",
	);
	expect(getActive()).not.toContain(SLIDE_INSPECT_TOOL);
	expect(getActive()).not.toContain(SLIDE_EDIT_TOOL);

	// Routing into figures-presentation unlocks both tools
	await autoUnlockRouteAsync(
		pi,
		makeMockCtx(plainDir),
		indexed,
		[],
		{ domains: ["figures-presentation"], expanded: false, details: { confidence: 0.95 } },
		"帮我修改第 2 页幻灯片标题并导出 PPTX",
	);
	expect(getActive()).toContain(SLIDE_INSPECT_TOOL);
	expect(getActive()).toContain(SLIDE_EDIT_TOOL);

	// Policy-restricted session (e.g. review bot allowing only slide_inspect) never unlocks slide_edit
	const restricted = makeMockPi(["read"]);
	registerSlidesTools(restricted.pi);
	expect(isSlideDeckWorkspace(deckDir)).toBe(true);
	expect(isSlideDeckWorkspace(plainDir)).toBe(false);
	autoUnlockRoute(restricted.pi, makeMockCtx(deckDir), indexed, [], undefined, "检查第 1 页排版", {
		policy: { allowedTools: ["read", SLIDE_INSPECT_TOOL] },
	});
	expect(restricted.getActive()).toContain(SLIDE_INSPECT_TOOL);
	expect(restricted.getActive()).not.toContain(SLIDE_EDIT_TOOL);
});

it("review.md grants read-only slide_inspect and forbids slide_edit", async () => {
	const reviewMd = await readFile(resolve(import.meta.dirname, "../../agents/review.md"), "utf8");
	const toolsLine = reviewMd.match(/^tools:\s*\[([^\]]+)\]/mu)?.[1] ?? "";
	const tools = toolsLine.split(",").map((s) => s.trim());
	expect(tools).toContain(SLIDE_INSPECT_TOOL);
	expect(tools).not.toContain(SLIDE_EDIT_TOOL);
});

it("droneHarnessReadOnly registers read-only slide_inspect and never registers slide_edit", () => {
	const { pi, registered } = makeMockPi(["read"]);
	const readonlyPi = {
		...pi,
		on: () => undefined,
	} as unknown as ExtensionAPI;
	droneHarnessReadOnly(readonlyPi);
	const names = registered.map((t) => t.name);
	expect(names).toContain(SLIDE_INSPECT_TOOL);
	expect(names).not.toContain(SLIDE_EDIT_TOOL);
});

it("slide_edit enforces expectedHeadRev + summary and fails cleanly without bridge", async () => {
	const { pi } = makeMockPi();
	const inspectTool = makeSlideInspectTool(pi);
	const editTool = makeSlideEditTool(pi);
	const ctx = makeMockToolCtx("/tmp/deck");

	const noBridge = await inspectTool.execute("c1", { action: "deck_status" }, undefined, undefined, ctx);
	expect((noBridge.details as { code: string }).code).toBe("BRIDGE_UNAVAILABLE");

	const missingRev = await editTool.execute(
		"c2",
		{ action: "patch_elements", slideIndex: 1, ops: [{ op: "delete", elementId: "el_1" }] },
		undefined,
		undefined,
		ctx,
	);
	expect((missingRev.details as { code: string }).code).toBe("INVALID_ARGS");

	const missingSummary = await editTool.execute(
		"c3",
		{
			action: "patch_elements",
			slideIndex: 1,
			expectedHeadRev: "r0001",
			ops: [{ op: "delete", elementId: "el_1" }],
		},
		undefined,
		undefined,
		ctx,
	);
	expect((missingSummary.details as { code: string }).code).toBe("INVALID_ARGS");
});

it("slide_edit returns actionable guidance for conflict, user-edit guard, and lock errors", async () => {
	const { pi } = makeMockPi();
	const editTool = makeSlideEditTool(pi);
	const ctx = makeMockToolCtx("/tmp/deck");

	let nextError: { code: string; message: string; details?: Record<string, unknown> } = {
		code: "REVISION_CONFLICT",
		message: "expected r0001, current HEAD is r0002",
		details: { currentHeadRev: "r0002" },
	};
	pi.events.on(SLIDES_COMMAND_TOPIC, (raw: unknown) => {
		const req = raw as SlidesCommandRequest;
		if (!req.claim()) return;
		req.reply({ ok: false, ...nextError });
	});

	const runPatch = (id: string, expectedHeadRev: string) =>
		editTool.execute(
			id,
			{
				action: "patch_elements",
				slideIndex: 1,
				expectedHeadRev,
				summary: "update title",
				ops: [{ op: "update_text", elementId: "el_t01", text: "New" }],
			},
			undefined,
			undefined,
			ctx,
		);

	const conflictRes = await runPatch("c4", "r0001");
	expect((conflictRes.details as { code: string; guidance: string }).code).toBe("REVISION_CONFLICT");
	expect((conflictRes.details as { guidance: string }).guidance).toContain("slide_inspect");

	nextError = {
		code: "USER_EDIT_PROTECTED",
		message: "Slide has recent user edits",
		details: { lastUserRevId: "r0002" },
	};
	const protectedRes = await runPatch("c5", "r0002");
	expect((protectedRes.details as { guidance: string }).guidance).toContain("acknowledgeUserEditRev");

	nextError = { code: "SLIDE_LOCKED_BY_USER", message: "Slide is locked" };
	const lockedRes = await runPatch("c6", "r0002");
	expect((lockedRes.details as { guidance: string }).guidance).toContain("lockedByUser");
});
