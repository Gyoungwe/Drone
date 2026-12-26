import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EventBus, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { makeSlideEditTool, makeSlideInspectTool, SLIDES_COMMAND_TOPIC } from "@gyoungwe/drone-harness";
import { expect, it, vi } from "vitest";
import { createSlidesHandlers } from "../nsh-host/handlers/slides";
import type { DroneEvent, NshHostContext } from "../nsh-host/types";
import { answerSlidesCommand } from "./slides-bridge";

const SAMPLE_SLIDE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
  <rect id="bg_card" x="40" y="40" width="1200" height="640" fill="#FAF8F5"/>
  <text id="el_t01" x="80" y="140" font-size="42" fill="#1F2937">Original Title</text>
  <text id="el_t02" x="80" y="220" font-size="24" fill="#4B5563">Original Subtitle</text>
</svg>
`;

function makeEventBus(): EventBus {
	const ee = new EventEmitter();
	return {
		emit: (channel: string, data: unknown) => {
			ee.emit(channel, data);
		},
		on: (channel: string, handler: (data: unknown) => void) => {
			ee.on(channel, handler);
			return () => {
				ee.off(channel, handler);
			};
		},
	};
}

async function setupDeckFixture(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await realpath(await mkdtemp(resolve(tmpdir(), "drone-slides-bridge-")));
	const agentDir = resolve(root, "agent");
	const projectCwd = resolve(root, "project");
	const outsideDir = resolve(root, "outside");
	await mkdir(agentDir, { recursive: true });
	await mkdir(projectCwd, { recursive: true });
	await mkdir(outsideDir, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	const events: DroneEvent[] = [];
	const cleanups: Array<() => void> = [];
	const ctx: NshHostContext = {
		onClose: (cb) => cleanups.push(cb),
		backend: {
			sessions: {
				createSession: vi.fn(async ({ cwd }: { cwd: string }) => ({ sessionId: "s-1", cwd })),
				setSessionName: vi.fn(async () => undefined),
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
			projectTrust: {
				read: () => ({ trusted: true, fingerprint: "fp" }),
			} as unknown as NonNullable<NshHostContext["backend"]["projectTrust"]>,
		},
		agentDir,
		defaultCwd: projectCwd,
		workspaceRoots: new Set([projectCwd]),
		emitEvent: (ev) => events.push(ev),
	};
	const handlers = createSlidesHandlers(ctx, { watcher: { debounceMs: 20 } });
	onTestFinished(() => {
		for (const fn of cleanups) fn();
	});

	const callRpc = async (method: string, arg?: unknown) => {
		const fn = handlers[method];
		if (!fn) throw new Error(`Missing RPC: ${method}`);
		return fn(arg);
	};

	const created = (await callRpc("slides.createDeck", {
		title: "Wave 1B Demo",
		bindingMode: "project-bound",
		projectCwd,
	})) as { deck: { id: string; deckDir: string } };
	await mkdir(join(created.deck.deckDir, "svg_output"), { recursive: true });
	await writeFile(join(created.deck.deckDir, "svg_output", "01_cover.svg"), SAMPLE_SLIDE_SVG, "utf8");

	const bus = makeEventBus();
	const unsub = answerSlidesCommand(bus, { agentDir, defaultCwd: projectCwd });
	onTestFinished(() => unsub());

	const inspectTool = makeSlideInspectTool({ events: bus });
	const editTool = makeSlideEditTool({ events: bus });
	const toolCtx = { cwd: projectCwd } as unknown as ExtensionToolContext;

	return {
		deck: created.deck,
		projectCwd,
		outsideDir,
		events,
		callRpc,
		bus,
		inspectTool,
		editTool,
		toolCtx,
	};
}

it("blocks stale revision and unprotected overwrite, then allows untouched edit and acknowledged edit", async ({
	onTestFinished,
}) => {
	const { deck, events, callRpc, inspectTool, editTool, toolCtx } = await setupDeckFixture(onTestFinished);
	const statusRes = await inspectTool.execute(
		"i1",
		{ action: "deck_status", deckId: deck.id },
		undefined,
		undefined,
		toolCtx,
	);
	expect((statusRes.details as { headRevId: string }).headRevId).toBe("r0001");

	const userPatch = (await callRpc("slides.patchElements", {
		deckId: deck.id,
		slideIndex: 1,
		expectedHeadRev: "r0001",
		summary: "用户手动润色主标题",
		ops: [{ op: "update_text", elementId: "el_t01", text: "Human Polished Title" }],
	})) as { headRevId: string };
	expect(userPatch.headRevId).toBe("r0002");

	const patchViaAgent = (
		id: string,
		expectedHeadRev: string,
		elementId: string,
		text: string,
		acknowledgeUserEditRev?: string,
	) =>
		editTool.execute(
			id,
			{
				action: "patch_elements",
				deckId: deck.id,
				slideIndex: 1,
				expectedHeadRev,
				...(acknowledgeUserEditRev ? { acknowledgeUserEditRev } : {}),
				summary: `AI 更新 ${elementId}`,
				ops: [{ op: "update_text", elementId, text }],
			},
			undefined,
			undefined,
			toolCtx,
		);

	const staleRes = await patchViaAgent("e1", "r0001", "el_t01", "Stale");
	expect(staleRes.details).toMatchObject({ ok: false, code: "REVISION_CONFLICT" });
	expect((staleRes.details as { guidance: string }).guidance).toContain("r0002");

	const protectedRes = await patchViaAgent("e2", "r0002", "el_t01", "Overwrite");
	expect(protectedRes.details).toMatchObject({ ok: false, code: "USER_EDIT_PROTECTED" });
	expect((protectedRes.details as { guidance: string }).guidance).toContain("acknowledgeUserEditRev");

	const eventsBefore = events.length;
	const okUntouched = await patchViaAgent("e3", "r0002", "el_t02", "Agent Updated Subtitle");
	expect(okUntouched.details).toMatchObject({
		headRevId: "r0003",
		revision: { actor: "agent", source: "agent_tool" },
	});
	expect(
		events
			.slice(eventsBefore)
			.some((e) => e.type === "slide_deck_updated" && e.deckId === deck.id && e.reason === "slides"),
	).toBe(true);

	const okAck = await patchViaAgent("e4", "r0003", "el_t01", "Human Polished Title v2", "r0002");
	expect((okAck.details as { headRevId: string }).headRevId).toBe("r0004");
});

it("injects user_edited_slides prompt guard and blocks agent edits on user-locked slides", async ({
	onTestFinished,
}) => {
	const { deck, callRpc, editTool, toolCtx } = await setupDeckFixture(onTestFinished);
	const promptBefore = (await callRpc("slides.buildActionPrompt", {
		deckId: deck.id,
		action: "regenerate_slide",
		slideIndex: 1,
	})) as { prompt: string };
	expect(promptBefore.prompt).not.toContain("user_edited_slides");

	await callRpc("slides.patchElements", {
		deckId: deck.id,
		slideIndex: 1,
		expectedHeadRev: "r0001",
		summary: "用户手动润色主标题",
		ops: [{ op: "update_text", elementId: "el_t01", text: "Human Polished Title" }],
	});
	const promptAfter = (await callRpc("slides.buildActionPrompt", {
		deckId: deck.id,
		action: "regenerate_slide",
		slideIndex: 1,
	})) as { prompt: string };
	expect(promptAfter.prompt).toContain("user_edited_slides:");
	expect(promptAfter.prompt).toContain("01_cover");
	expect(promptAfter.prompt).toContain("el_t01");
	expect(promptAfter.prompt).toContain("slide_inspect");

	await callRpc("slides.setSlideLock", { deckId: deck.id, slideIndex: 1, locked: true });
	const lockedPrompt = (await callRpc("slides.buildActionPrompt", {
		deckId: deck.id,
		action: "apply_template",
	})) as { prompt: string };
	expect(lockedPrompt.prompt).toContain("已锁定");

	const lockedRes = await editTool.execute(
		"e5",
		{
			action: "patch_elements",
			deckId: deck.id,
			slideIndex: 1,
			expectedHeadRev: "r0002",
			acknowledgeUserEditRev: "r0002",
			summary: "AI 尝试修改锁定页",
			ops: [{ op: "update_text", elementId: "el_t02", text: "Blocked" }],
		},
		undefined,
		undefined,
		toolCtx,
	);
	expect(lockedRes.details).toMatchObject({ ok: false, code: "SLIDE_LOCKED_BY_USER" });
});

it("bridge enforces read-only action boundaries and rejects unregistered out-of-workspace deckDir", async ({
	onTestFinished,
}) => {
	const { deck, outsideDir, bus, inspectTool, toolCtx } = await setupDeckFixture(onTestFinished);

	// Resolving by registered deckDir works
	const byDir = await inspectTool.execute(
		"d1",
		{ action: "inspect_slide", deckDir: deck.deckDir, slideIndex: 1 },
		undefined,
		undefined,
		toolCtx,
	);
	expect((byDir.details as { slideId: string; elements: unknown[] }).slideId).toBe("01_cover");
	expect((byDir.details as { elements: unknown[] }).elements.length).toBeGreaterThanOrEqual(2);

	// Out-of-workspace unregistered deckDir fails closed
	const escaped = await inspectTool.execute(
		"d2",
		{ action: "deck_status", deckDir: outsideDir },
		undefined,
		undefined,
		toolCtx,
	);
	expect(escaped.details).toMatchObject({ ok: false, code: "INVALID_PATH" });

	// Raw forged command attempting write action over slide_inspect fails closed
	const forged = await new Promise<unknown>((done) => {
		let claimed = false;
		bus.emit(SLIDES_COMMAND_TOPIC, {
			v: 1,
			tool: "slide_inspect",
			action: "patch_elements",
			cwd: deck.deckDir,
			params: { deckId: deck.id },
			claim: () => {
				if (claimed) return false;
				claimed = true;
				return true;
			},
			reply: (res: Promise<unknown>) => void res.then(done),
		});
	});
	expect(forged).toMatchObject({ ok: false, code: "FORBIDDEN_ACTION" });
});
