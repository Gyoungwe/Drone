import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SessionMeta } from "@drone/shared";
import { expect, it, vi } from "vitest";
import { collectPersistedWorkspaceRoots } from "../daemon";
import { createNshRouter } from "../router";
import type { NshHostContext, SessionDetail } from "../types";
import { resolveProjectDisplayName } from "./slides-store";

function makeMockSessions(defaultCwd: string) {
	const activeRuntime: Array<{ sessionId: string; streaming: boolean }> = [];
	const setNameCalls: Array<{ sessionId: string; name: string }> = [];
	const createCalls: Array<Record<string, unknown>> = [];
	const promptCalls: Array<{ sessionId: string; text: string }> = [];
	let seq = 0;
	const sessions = {
		createSession: vi.fn(async (input: Record<string, unknown>): Promise<SessionMeta> => {
			createCalls.push(input);
			seq += 1;
			const sessionId = `slide-sess-${seq}`;
			activeRuntime.push({ sessionId, streaming: false });
			const now = Date.now();
			return {
				sessionId,
				cwd: String(input.cwd ?? defaultCwd),
				name: "Untitled session",
				createdAt: now,
				modifiedAt: now,
				active: true,
				messageCount: 0,
				model:
					typeof input.provider === "string" && typeof input.modelId === "string"
						? { provider: input.provider, modelId: input.modelId }
						: undefined,
			};
		}),
		setSessionName: vi.fn(async (sessionId: string, name: string) => {
			setNameCalls.push({ sessionId, name });
		}),
		listAllSessions: vi.fn(async () => []),
		findSessionMeta: vi.fn(async () => undefined),
		listActiveSessionRuntime: vi.fn(() => activeRuntime),
		listArchivedSessionIds: vi.fn(async () => []),
		listPendingAsks: vi.fn(() => []),
		getSessionMessages: vi.fn(async () => []),
		getTodos: vi.fn(() => []),
		getContextUsage: vi.fn(async () => ({ tokens: 0, contextWindow: 128_000, percent: 0 })),
		prompt: vi.fn(async (sessionId: string, text: string) => {
			promptCalls.push({ sessionId, text });
			return { kind: "prompt", assistantMessageId: `msg-${promptCalls.length}` };
		}),
	} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>;
	return { sessions, createCalls, setNameCalls, promptCalls };
}

async function makeRouterFixture(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await realpath(await mkdtemp(resolve(tmpdir(), "drone-slides-session-")));
	const agentDir = resolve(root, "agent");
	const projectCwd = resolve(root, "drone-nsh-test");
	const standaloneDir = resolve(root, "custom-standalone-deck");
	await mkdir(join(agentDir, "drone", "nsh"), { recursive: true });
	await mkdir(projectCwd, { recursive: true });
	await mkdir(standaloneDir, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	const { sessions, createCalls, setNameCalls, promptCalls } = makeMockSessions(projectCwd);
	const recordSessionMeta = vi.fn();
	const ctx: NshHostContext = {
		agentDir,
		defaultCwd: projectCwd,
		workspaceRoots: new Set([projectCwd]),
		emitEvent: vi.fn(),
		telemetry: { recordSessionMeta } as unknown as NshHostContext["telemetry"],
		backend: {
			projectTrust: {
				read: () => ({ trusted: true, fingerprint: "fp" }),
			} as unknown as NonNullable<NshHostContext["backend"]["projectTrust"]>,
			sessionPermissions: {
				setMode: vi.fn(),
			} as unknown as NonNullable<NshHostContext["backend"]["sessionPermissions"]>,
			models: {
				getPrefs: vi.fn(async () => ({ defaultModel: "openai/gpt-test", hiddenModels: [] })),
			} as unknown as NonNullable<NshHostContext["backend"]["models"]>,
			settings: {
				listProviders: vi.fn(async () => [
					{
						id: "openai",
						name: "OpenAI",
						configured: true,
						models: [{ id: "gpt-test", name: "GPT Test", contextWindow: 128_000 }],
					},
				]),
			} as unknown as NonNullable<NshHostContext["backend"]["settings"]>,
			sessions,
		},
	};
	const router = createNshRouter(ctx);
	return {
		root,
		agentDir,
		projectCwd,
		standaloneDir,
		ctx,
		router,
		createCalls,
		setNameCalls,
		promptCalls,
		recordSessionMeta,
	};
}

it("routes slides.createDeck through sessions.create so sessions.get and sessions.send hit fresh in both project-bound and standalone modes", async ({
	onTestFinished,
}) => {
	const fx = await makeRouterFixture(onTestFinished);
	await writeFile(
		join(fx.agentDir, "drone", "nsh", "projects.json"),
		JSON.stringify([{ id: "p1", name: "test", cwd: fx.projectCwd }]),
		"utf8",
	);

	// 1) project-bound mode + P2-1 project display name
	const projRes = (await fx.router.invoke("slides.createDeck", [
		{
			title: "Group Meeting",
			bindingMode: "project-bound",
			projectId: "p1",
			projectCwd: fx.projectCwd,
		},
	])) as { deck: { sessionId: string; projectName?: string }; initialPrompt: string };

	expect(projRes.deck.projectName).toBe("test");
	expect(fx.createCalls[0]).toMatchObject({ cwd: fx.projectCwd, provider: "openai", modelId: "gpt-test" });
	expect(fx.setNameCalls[0]).toEqual({ sessionId: projRes.deck.sessionId, name: "Group Meeting" });
	expect(fx.recordSessionMeta).toHaveBeenCalledWith(projRes.deck.sessionId, "Group Meeting");

	const projDetail = (await fx.router.invoke("sessions.get", [projRes.deck.sessionId])) as SessionDetail;
	expect(projDetail.meta.id).toBe(projRes.deck.sessionId);
	expect(projDetail.meta.title).toBe("Group Meeting");

	const projSend = (await fx.router.invoke("sessions.send", [
		projRes.deck.sessionId,
		projRes.initialPrompt,
	])) as { messageId: string };
	expect(projSend.messageId).toBe("msg-1");
	expect(fx.promptCalls[0]?.sessionId).toBe(projRes.deck.sessionId);

	// 2) standalone mode
	const soloRes = (await fx.router.invoke("slides.createDeck", [
		{
			title: "Standalone Defense",
			bindingMode: "standalone",
			customDir: fx.standaloneDir,
		},
	])) as { deck: { sessionId: string; deckDir: string }; initialPrompt: string };

	expect(soloRes.deck.deckDir).toBe(fx.standaloneDir);
	const soloDetail = (await fx.router.invoke("sessions.get", [soloRes.deck.sessionId])) as SessionDetail;
	expect(soloDetail.meta.id).toBe(soloRes.deck.sessionId);
	expect(soloDetail.meta.title).toBe("Standalone Defense");

	const soloSend = (await fx.router.invoke("sessions.send", [
		soloRes.deck.sessionId,
		soloRes.initialPrompt,
	])) as { messageId: string };
	expect(soloSend.messageId).toBe("msg-2");
	expect(fx.promptCalls[1]?.sessionId).toBe(soloRes.deck.sessionId);
});

it("resolves project display name from projects.json with fallback and collects persisted slide deck roots safely", async ({
	onTestFinished,
}) => {
	const root = await realpath(await mkdtemp(resolve(tmpdir(), "drone-slides-meta-")));
	const agentDir = resolve(root, "agent");
	const projectDir = resolve(root, "drone-nsh-test");
	const customDeckDir = resolve(root, "external-deck-dir");
	const customWorkspaceDir = resolve(root, "external-workspace-dir");
	const plainFile = resolve(root, "not-a-dir.txt");
	const symDir = resolve(root, "symlink-dir");
	await mkdir(join(agentDir, "drone", "nsh"), { recursive: true });
	await mkdir(join(agentDir, "drone", "slides"), { recursive: true });
	await mkdir(projectDir, { recursive: true });
	await mkdir(customDeckDir, { recursive: true });
	await mkdir(customWorkspaceDir, { recursive: true });
	await writeFile(plainFile, "hello", "utf8");
	if (process.platform !== "win32") await symlink(customDeckDir, symDir);
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	// P2-1: projectId match, path-only match, and corrupt/missing fallback
	const projectsJson = join(agentDir, "drone", "nsh", "projects.json");
	await writeFile(projectsJson, JSON.stringify([{ id: "p1", name: "test", cwd: projectDir }]), "utf8");
	expect(resolveProjectDisplayName(agentDir, "p1", projectDir)).toBe("test");
	expect(resolveProjectDisplayName(agentDir, undefined, projectDir)).toBe("test");
	await writeFile(projectsJson, "{bad-json", "utf8");
	expect(resolveProjectDisplayName(agentDir, "p1", projectDir)).toBe("drone-nsh-test");

	// P2-2: collectPersistedWorkspaceRoots includes valid slide deck roots & ignores bad entries
	const decksJson = join(agentDir, "drone", "slides", "decks.json");
	await writeFile(
		decksJson,
		JSON.stringify({
			version: 1,
			decks: [
				{ deckDir: customDeckDir, workspaceCwd: customWorkspaceDir },
				{ deckDir: plainFile, workspaceCwd: symDir },
				{ deckDir: "relative/path", workspaceCwd: resolve(root, "missing-dir") },
			],
		}),
		"utf8",
	);
	const roots = collectPersistedWorkspaceRoots(agentDir);
	expect(roots).toContain(customDeckDir);
	expect(roots).toContain(customWorkspaceDir);
	expect(roots).not.toContain(plainFile);
	expect(roots).not.toContain(symDir);

	// Bad JSON in decks.json must be ignored safely
	await writeFile(decksJson, "{not-valid-json", "utf8");
	const afterBad = collectPersistedWorkspaceRoots(agentDir);
	expect(afterBad).not.toContain(customDeckDir);
});
