import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	RECALL_CANDIDATES_CHANNEL,
	type RecallCandidateItem,
	type RecallCandidatesRequest,
} from "@gyoungwe/drone-harness";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "./memory/store";
import { canonicalProjectId } from "./project-id";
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

describe("SessionService memory candidate provider", () => {
	it("provides scoped observations through the recall channel without a legacy prompt injection", async () => {
		const cwd = makeTempDir("drone-recall-cwd-");
		const store = new MemoryStore(":memory:");
		const service = new SessionService({ memory: store, projectTrust: false });
		try {
			store.add({
				projectId: canonicalProjectId(cwd),
				sessionId: "s1",
				sourceKey: "obs-1",
				kind: "change",
				title: "Updated DESeq2 script",
				body: "Filtered low-count genes before dispersion estimation.",
			});
			const deps = service.sessionExtensionDependencies();
			const factories = buildSessionExtensionFactories(deps, cwd, undefined);
			const memoryFactory = factories.find((entry) => entry.name === "memory");
			expect(memoryFactory).toBeDefined();

			const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
			const events = new Map<string, (event: unknown) => unknown>();
			const pi = {
				events: {
					on: (channel: string, handler: (event: unknown) => unknown) => events.set(channel, handler),
				},
				on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
				registerTool: () => undefined,
				appendEntry: () => undefined,
			};
			(memoryFactory as { factory: (api: unknown) => void }).factory(pi);
			const sessionManager = { getSessionId: () => "s2" };
			const ctx = { sessionManager, isProjectTrusted: () => true, model: { id: "test-model" } };
			const event = { messageType: "user", prompt: "DESeq2 script", systemPrompt: "base prompt" };
			await handlers.get("before_agent_start")?.(event, ctx);
			handlers.get("session_start")?.({}, ctx);

			const candidates: RecallCandidateItem[] = [];
			const waits: Promise<unknown>[] = [];
			const request: RecallCandidatesRequest = {
				v: 1,
				query: "DESeq2 script",
				memoryQuery: "DESeq2 script",
				sessionId: "s2",
				projectTrusted: true,
				needVault: false,
				needSessionRecall: true,
				needTemporal: false,
				limit: 12,
				add: (items) => candidates.push(...items),
				waitUntil: (promise) => waits.push(promise),
			};
			events.get(RECALL_CANDIDATES_CHANNEL)?.(request);
			await Promise.all(waits);

			expect(candidates).toEqual([
				expect.objectContaining({
					title: "Updated DESeq2 script",
					summary: "Updated DESeq2 script：Filtered low-count genes before dispersion estimation.",
					projectScoped: true,
				}),
			]);
			expect(store.status(canonicalProjectId(cwd)).lastLoaded).toBe(1);
		} finally {
			store.close();
		}
	});
});
