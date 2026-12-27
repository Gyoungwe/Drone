import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import type { NshHostContext } from "../types";
import { createSlidesHandlers } from "./slides";
import { decksFilePath } from "./slides-store";

async function makeSlidesFixture(
	onTestFinished: (fn: () => Promise<void> | void) => void,
	findSessionMeta = vi.fn(async () => undefined),
) {
	const root = await realpath(await mkdtemp(resolve(tmpdir(), "drone-slides-sec-")));
	const agentDir = resolve(root, "agent");
	const projectCwd = resolve(root, "bio-project");
	const standaloneRoot = resolve(root, "standalone-slides");
	await mkdir(agentDir, { recursive: true });
	await mkdir(projectCwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const closeHooks: Array<() => void> = [];
	const ctx: NshHostContext = {
		onClose: (cb) => closeHooks.push(cb),
		backend: {
			sessions: {
				createSession: vi.fn(async ({ cwd }: { cwd: string }) => ({ sessionId: "s-deck-1", cwd })),
				setSessionName: vi.fn(async () => undefined),
				findSessionMeta,
				listActiveSessionRuntime: () => [],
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
	const handlers = createSlidesHandlers(ctx, {
		store: { standaloneRoot },
		watcher: { debounceMs: 20 },
		platform: "darwin",
	});
	return { root, agentDir, projectCwd, standaloneRoot, ctx, handlers, findSessionMeta, closeHooks };
}

it("P1-5: preserves existing session history on lookup errors and handles malformed createdAt safely", async ({
	onTestFinished,
}) => {
	const { agentDir, projectCwd, handlers, findSessionMeta, closeHooks } =
		await makeSlidesFixture(onTestFinished);
	const created = (await handlers["slides.createDeck"]?.({
		title: "Existing History Deck",
		bindingMode: "project-bound",
		projectCwd,
	})) as { deck: { id: string; sessionId: string } };
	await handlers["slides.getDeckSnapshot"]?.({ deckId: created.deck.id });
	const safeCwd = `--${resolve(projectCwd)
		.replace(/^[/\\]/u, "")
		.replaceAll(/[/\\:]/gu, "-")}--`;
	const sessionsDir = join(agentDir, "sessions", safeCwd);
	const [existingFile] = (await readdir(sessionsDir)).filter((f) =>
		f.endsWith(`_${created.deck.sessionId}.jsonl`),
	);
	const existingPath = join(sessionsDir, existingFile ?? "");
	const historyContent = `${await readFile(existingPath, "utf8")}${JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "keep me" } })}\n`;
	await writeFile(existingPath, historyContent, "utf8");
	findSessionMeta.mockRejectedValueOnce(new Error("transient read error"));
	await handlers["slides.getDeckSnapshot"]?.({ deckId: created.deck.id });
	await handlers["slides.getDeckSnapshot"]?.({ deckId: created.deck.id });
	expect(
		(await readdir(sessionsDir)).filter((f) => f.endsWith(`_${created.deck.sessionId}.jsonl`)),
	).toHaveLength(1);
	expect(await readFile(existingPath, "utf8")).toBe(historyContent);

	const storeFile = decksFilePath(agentDir);
	const persisted = JSON.parse(await readFile(storeFile, "utf8")) as {
		version: number;
		decks: Array<Record<string, unknown>>;
	};
	persisted.decks.push(
		{
			...persisted.decks[0],
			id: "deck-bad-ts",
			slug: "bad-ts",
			sessionId: "rpc-bad-ts",
			createdAt: 1e17,
			updatedAt: Date.now(),
		},
		{
			...persisted.decks[0],
			id: "deck-bad-sid",
			slug: "bad-sid",
			sessionId: "../escape",
			createdAt: Date.now(),
			updatedAt: Date.now(),
		},
	);
	await writeFile(storeFile, `${JSON.stringify(persisted)}\n`, "utf8");
	await handlers["slides.getDeckSnapshot"]?.({ deckId: "deck-bad-ts" });
	await handlers["slides.getDeckSnapshot"]?.({ deckId: "deck-bad-sid" });
	expect((await readdir(sessionsDir)).filter((f) => f.endsWith("_rpc-bad-ts.jsonl"))).toHaveLength(1);
	expect((await readdir(sessionsDir)).some((f) => f.includes("escape"))).toBe(false);
	for (const cb of closeHooks) cb();
});

it("P1-5: rejects symlinked sessions directory and never writes outside agentDir/sessions", async ({
	onTestFinished,
}) => {
	if (process.platform === "win32") return;
	const { root, projectCwd, standaloneRoot, ctx, closeHooks } = await makeSlidesFixture(onTestFinished);
	const outside = await mkdtemp(resolve(tmpdir(), "drone-slides-sym-out-"));
	onTestFinished(() => rm(outside, { recursive: true, force: true }));
	const symAgentDir = resolve(root, "agent-sym");
	await mkdir(symAgentDir, { recursive: true });
	await symlink(outside, join(symAgentDir, "sessions"));
	const symHandlers = createSlidesHandlers(
		{ ...ctx, agentDir: symAgentDir },
		{ store: { standaloneRoot }, watcher: { debounceMs: 20 }, platform: "darwin" },
	);
	const symCreated = (await symHandlers["slides.createDeck"]?.({
		title: "Symlink Deck",
		bindingMode: "project-bound",
		projectCwd,
	})) as { deck: { id: string } };
	await expect(symHandlers["slides.getDeckSnapshot"]?.({ deckId: symCreated.deck.id })).rejects.toMatchObject(
		{ code: "INVALID_PATH" },
	);
	expect(await readdir(outside)).toEqual([]);
	for (const cb of closeHooks) cb();
});
