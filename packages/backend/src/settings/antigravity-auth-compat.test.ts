import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsService } from "./settings";

describe("Antigravity google-antigravity auth.json compatibility & fallback catalog", () => {
	const cleanups: Array<() => Promise<void>> = [];
	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;

	afterEach(async () => {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		for (const fn of cleanups.splice(0)) await fn();
	});

	it("recognizes native Pi google-antigravity credentials read-only, exposes vision models, and probes without empty-model error", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "drone-agy-compat-"));
		cleanups.push(() => rm(agentDir, { recursive: true, force: true }));
		process.env.PI_CODING_AGENT_DIR = agentDir;

		const authPath = join(agentDir, "auth.json");
		const originalAuth = {
			"google-antigravity": {
				type: "oauth",
				access: "ya29.test-access",
				refresh: "1//test-refresh",
				expires: Date.now() + 3_600_000,
				email: "researcher@example.edu",
			},
		};
		await writeFile(authPath, JSON.stringify(originalAuth, null, 2));

		const completeSimple = vi.fn(async () => ({
			stopReason: "stop",
			content: [{ type: "text", text: "pong" }],
		}));
		const fakeRuntime = {
			refresh: vi.fn(async () => ({ aborted: false })),
			getProviders: () => [
				{
					id: "antigravity",
					name: "Antigravity",
					auth: { oauth: { loginLabel: "Google Antigravity", isSubscription: true } },
				},
			],
			getProviderAuthStatus: () => ({ configured: false, source: undefined, label: undefined }),
			getModels: () => [],
			getModel: () => undefined,
			completeSimple,
			logout: vi.fn(async () => undefined),
		};

		const service = new SettingsService(
			async () => fakeRuntime as unknown as import("../session-engine/sdk").ModelRuntime,
			async () => ({ account: null }),
		);

		const providers = await service.listProviders();
		const agy = providers.find((p) => p.id === "antigravity");
		expect(agy).toBeDefined();
		expect(agy?.configured).toBe(true);
		expect(agy?.authLabel).toBe("OAuth · researcher@example.edu");
		expect(agy?.models.length).toBeGreaterThan(0);
		expect(agy?.models.some((m) => m.imageInput)).toBe(true);

		const probe1 = await service.testProvider("antigravity");
		expect(probe1).toEqual({ ok: true, modelId: "gemini-2.5-pro" });
		const probe2 = await service.testProvider("google-antigravity");
		expect(probe2).toEqual({ ok: true, modelId: "gemini-2.5-pro" });
		expect(completeSimple).toHaveBeenCalledTimes(2);

		// Native Pi auth.json must remain untouched (read-only compatibility).
		const afterAuth = JSON.parse(await readFile(authPath, "utf8")) as Record<string, unknown>;
		expect(afterAuth).toEqual(originalAuth);
	});
});
