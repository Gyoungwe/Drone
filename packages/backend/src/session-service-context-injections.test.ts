import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "./memory/store";
import { canonicalProjectId } from "./project-id";
import { ContextBreakdownReader } from "./session/context-breakdown";
import { buildSessionExtensionFactories } from "./session-engine/extensions";
import { SessionService } from "./session-service";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("SessionService.sessionExtensionDependencies contextInjections", () => {
	it("passes contextInjections so memory recalls populate non-zero memory context breakdown", async () => {
		const cwd = makeTempDir("drone-r0b-cwd-");
		const store = new MemoryStore(":memory:");
		const service = new SessionService({ memory: store, projectTrust: false });
		try {
			const deps = service.sessionExtensionDependencies();
			expect(deps.contextInjections).toBe(service.contextInjections);

			store.add({
				projectId: canonicalProjectId(cwd),
				sessionId: "s1",
				sourceKey: "obs-1",
				kind: "change",
				title: "Updated DESeq2 script",
				body: "Filtered low-count genes before dispersion estimation.",
			});

			const factories = buildSessionExtensionFactories(deps, cwd, undefined);
			const memoryFactory = factories.find((entry) => entry.name === "memory");
			expect(memoryFactory).toBeDefined();

			const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
			const pi = {
				events: { on: () => () => undefined },
				on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => {
					handlers[name] = fn;
				},
				registerTool: () => undefined,
				appendEntry: () => undefined,
			};
			(memoryFactory as { factory: (api: unknown) => void }).factory(pi);

			const sessionManager = { getSessionId: () => "s2" };
			await handlers.before_agent_start?.(
				{
					messageType: "user",
					prompt: "DESeq2 script",
					systemPrompt: "base prompt",
					systemPromptOptions: { sections: {} },
				},
				{ sessionManager, isProjectTrusted: () => true, model: { id: "test-model" } },
			);

			expect(service.contextInjections.memoryBlock(sessionManager)).toContain("Updated DESeq2 script");

			const reader = new ContextBreakdownReader(service.contextInjections);
			const breakdown = reader.breakdown({
				messages: [],
				systemPrompt: "base prompt",
				isStreaming: false,
				sessionManager,
				model: { provider: "openai", id: "gpt-4o", contextWindow: 128_000 },
				settingsManager: {
					isProjectTrusted: () => true,
					getCompactionSettings: () => ({ enabled: false, reserveTokens: 0 }),
				},
				getContextUsage: () => undefined,
				getActiveToolNames: () => [],
				getAllTools: () => [],
			});
			const memoryCategory = breakdown.categories.find((cat) => cat.id === "memory");
			expect(memoryCategory?.tokens ?? 0).toBeGreaterThan(0);
		} finally {
			store.close();
		}
	});
});
