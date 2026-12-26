import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EventBus, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { makeSlideEditTool, makeSlideInspectTool } from "@gyoungwe/drone-harness";
import { expect, it, vi } from "vitest";
import { createSlidesHandlers } from "../nsh-host/handlers/slides";
import type { NshHostContext } from "../nsh-host/types";
import type { ChildPermissionContext } from "../tools/subagent/child-permission-context";
import { createChildEventBus } from "./child-event-bus";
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

function makeCtx(agentDir: string, projectCwd: string, cleanups: Array<() => void>): NshHostContext {
	return {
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
		emitEvent: () => undefined,
	};
}

async function setupSecurityFixture(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await realpath(await mkdtemp(resolve(tmpdir(), "drone-slides-sec-")));
	const agentDir = resolve(root, "agent");
	const projectA = resolve(root, "project-a");
	const projectB = resolve(root, "project-b");
	await mkdir(agentDir, { recursive: true });
	await mkdir(projectA, { recursive: true });
	await mkdir(projectB, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	const cleanups: Array<() => void> = [];
	onTestFinished(() => {
		for (const fn of cleanups) fn();
	});
	const handlersA = createSlidesHandlers(makeCtx(agentDir, projectA, cleanups), {
		watcher: { debounceMs: 20 },
	});
	const callA = async (method: string, arg?: unknown) => {
		const fn = handlersA[method];
		if (!fn) throw new Error(`Missing RPC: ${method}`);
		return fn(arg);
	};
	const deckA = (
		(await callA("slides.createDeck", {
			title: "Project A Deck",
			bindingMode: "project-bound",
			projectCwd: projectA,
		})) as { deck: { id: string; deckDir: string } }
	).deck;
	await mkdir(join(deckA.deckDir, "svg_output"), { recursive: true });
	await writeFile(join(deckA.deckDir, "svg_output", "01_cover.svg"), SAMPLE_SLIDE_SVG, "utf8");

	return { agentDir, projectA, projectB, deckA, callA, cleanups };
}

it("P1-1: blocks cross-project deck access and forged payload.cwd", async ({ onTestFinished }) => {
	const { agentDir, projectA, projectB, cleanups } = await setupSecurityFixture(onTestFinished);
	const handlersB = createSlidesHandlers(makeCtx(agentDir, projectB, cleanups), {
		watcher: { debounceMs: 20 },
	});
	const createB = handlersB["slides.createDeck"];
	if (!createB) throw new Error("Missing slides.createDeck");
	const deckB = (
		(await createB({
			title: "Project B Secret Deck",
			bindingMode: "project-bound",
			projectCwd: projectB,
		})) as { deck: { id: string; deckDir: string } }
	).deck;
	await mkdir(join(deckB.deckDir, "svg_output"), { recursive: true });
	await writeFile(join(deckB.deckDir, "svg_output", "01_secret.svg"), SAMPLE_SLIDE_SVG, "utf8");

	const busA = makeEventBus();
	const unsubA = answerSlidesCommand(busA, { agentDir, defaultCwd: projectA });
	onTestFinished(() => unsubA());
	const inspectA = makeSlideInspectTool({ events: busA });
	const forgedCtx = { cwd: projectB } as unknown as ExtensionToolContext;

	const crossId = await inspectA.execute(
		"x1",
		{ action: "deck_status", deckId: deckB.id },
		undefined,
		undefined,
		forgedCtx,
	);
	expect(crossId.details).toMatchObject({ ok: false, code: "FORBIDDEN_PATH" });

	const crossDir = await inspectA.execute(
		"x2",
		{ action: "deck_status", deckDir: deckB.deckDir },
		undefined,
		undefined,
		forgedCtx,
	);
	expect(crossDir.details).toMatchObject({ ok: false, code: "FORBIDDEN_PATH" });
});

it("P1-1: blocks slide_edit in read-only session, plan mode, and review child bot", async ({
	onTestFinished,
}) => {
	const { agentDir, projectA, deckA } = await setupSecurityFixture(onTestFinished);
	const toolCtx = { cwd: projectA } as unknown as ExtensionToolContext;
	const noteArgs = {
		action: "update_notes" as const,
		deckId: deckA.id,
		slideIndex: 1,
		markdown: "x",
		expectedHeadRev: "r0001",
		summary: "try",
	};

	const busChild = makeEventBus();
	const unsubChild = answerSlidesCommand(busChild, {
		agentDir,
		defaultCwd: projectA,
		expectedSessionId: () => "sess-main",
		childContext: (sid) =>
			sid === "child-review"
				? ({ botName: "review", sessionId: sid } as unknown as ChildPermissionContext)
				: undefined,
	});
	onTestFinished(() => unsubChild());
	const reviewBus = createChildEventBus(busChild, "child-review");
	const reviewInspect = makeSlideInspectTool({ events: reviewBus });
	const reviewEdit = makeSlideEditTool({ events: reviewBus });

	expect(
		(
			await reviewInspect.execute(
				"r1",
				{ action: "deck_status", deckId: deckA.id },
				undefined,
				undefined,
				toolCtx,
			)
		).details,
	).toMatchObject({ deckId: deckA.id });
	expect((await reviewEdit.execute("r2", noteArgs, undefined, undefined, toolCtx)).details).toMatchObject({
		ok: false,
		code: "READ_ONLY_SESSION",
	});

	const busRo = makeEventBus();
	const unsubRo = answerSlidesCommand(busRo, {
		agentDir,
		defaultCwd: projectA,
		expectedSessionId: () => "sess-ro",
		isReadOnlySession: () => true,
	});
	onTestFinished(() => unsubRo());
	expect(
		(await makeSlideEditTool({ events: busRo }).execute("ro1", noteArgs, undefined, undefined, toolCtx))
			.details,
	).toMatchObject({ ok: false, code: "READ_ONLY_SESSION" });

	const busPlan = makeEventBus();
	const unsubPlan = answerSlidesCommand(busPlan, {
		agentDir,
		defaultCwd: projectA,
		expectedSessionId: () => "sess-plan",
		mode: () => "plan",
	});
	onTestFinished(() => unsubPlan());
	expect(
		(await makeSlideEditTool({ events: busPlan }).execute("p1", noteArgs, undefined, undefined, toolCtx))
			.details,
	).toMatchObject({ ok: false, code: "READ_ONLY_MODE" });
});

it("P2-4 & P1-2: protects notes after element edits and blocks agent rollback on locked slide", async ({
	onTestFinished,
}) => {
	const { agentDir, projectA, deckA, callA } = await setupSecurityFixture(onTestFinished);
	const bus = makeEventBus();
	const unsub = answerSlidesCommand(bus, { agentDir, defaultCwd: projectA });
	onTestFinished(() => unsub());
	const editTool = makeSlideEditTool({ events: bus });
	const toolCtx = { cwd: projectA } as unknown as ExtensionToolContext;

	await callA("slides.patchElements", {
		deckId: deckA.id,
		slideIndex: 1,
		expectedHeadRev: "r0001",
		summary: "用户修改标题",
		ops: [{ op: "update_text", elementId: "el_t01", text: "User Title" }],
	});
	await callA("slides.saveSlideNote", { deckId: deckA.id, index: 1, content: "User speaker notes" });
	const noteOverwrite = await editTool.execute(
		"n1",
		{
			action: "update_notes",
			deckId: deckA.id,
			slideIndex: 1,
			markdown: "AI overwrite",
			expectedHeadRev: "r0003",
			summary: "AI 改备注",
		},
		undefined,
		undefined,
		toolCtx,
	);
	expect(noteOverwrite.details).toMatchObject({ ok: false, code: "USER_EDIT_PROTECTED" });

	await callA("slides.setSlideLock", { deckId: deckA.id, slideIndex: 1, locked: true });
	const rbSlide = await editTool.execute(
		"rb1",
		{
			action: "rollback",
			deckId: deckA.id,
			targetRev: "r0001",
			scope: "slide",
			slideIndex: 1,
			expectedHeadRev: "r0003",
			summary: "AI 回滚",
		},
		undefined,
		undefined,
		toolCtx,
	);
	expect(rbSlide.details).toMatchObject({ ok: false, code: "SLIDE_LOCKED_BY_USER" });

	const rbDeck = await editTool.execute(
		"rb2",
		{
			action: "rollback",
			deckId: deckA.id,
			targetRev: "r0001",
			scope: "deck",
			expectedHeadRev: "r0003",
			summary: "AI 整套回滚",
		},
		undefined,
		undefined,
		toolCtx,
	);
	expect(rbDeck.details).toMatchObject({ ok: false, code: "SLIDE_LOCKED_BY_USER" });
});

it("P1-2: preserves slide user lock after insert_blank renumbering", async ({ onTestFinished }) => {
	const { agentDir, projectA, deckA, callA } = await setupSecurityFixture(onTestFinished);
	const bus = makeEventBus();
	const unsub = answerSlidesCommand(bus, { agentDir, defaultCwd: projectA });
	onTestFinished(() => unsub());
	const editTool = makeSlideEditTool({ events: bus });
	const toolCtx = { cwd: projectA } as unknown as ExtensionToolContext;

	await callA("slides.setSlideLock", { deckId: deckA.id, slideIndex: 1, locked: true });
	const inserted = await editTool.execute(
		"ins1",
		{
			action: "manage_slides",
			deckId: deckA.id,
			op: "insert_blank",
			insertAfter: 0,
			title: "New Cover",
			expectedHeadRev: "r0001",
			summary: "插入新封面",
		},
		undefined,
		undefined,
		toolCtx,
	);
	const revAfterInsert = (inserted.details as { headRevId: string }).headRevId;
	expect(revAfterInsert).toBe("r0002");

	const patchShifted = await editTool.execute(
		"p2",
		{
			action: "patch_elements",
			deckId: deckA.id,
			slideIndex: 2,
			expectedHeadRev: revAfterInsert,
			summary: "尝试修改移位后的锁定页",
			ops: [{ op: "update_text", elementId: "el_t02", text: "Should fail" }],
		},
		undefined,
		undefined,
		toolCtx,
	);
	expect(patchShifted.details).toMatchObject({ ok: false, code: "SLIDE_LOCKED_BY_USER" });

	const deleteShifted = await editTool.execute(
		"del2",
		{
			action: "manage_slides",
			deckId: deckA.id,
			op: "delete",
			slideIndex: 2,
			expectedHeadRev: revAfterInsert,
			summary: "尝试删除移位后的锁定页",
		},
		undefined,
		undefined,
		toolCtx,
	);
	expect(deleteShifted.details).toMatchObject({ ok: false, code: "SLIDE_LOCKED_BY_USER" });
});
