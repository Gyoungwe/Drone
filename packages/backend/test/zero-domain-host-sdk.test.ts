import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@drone/shared";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBackend } from "../src/create-backend";
import { scanInstalledPackages } from "../src/services/installed-package-scan";

const roots: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) {
		await rm(root, { recursive: true, force: true });
	}
});

async function createZeroDomainFixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-zero-domain-sdk-")));
	roots.push(root);
	const userDataDir = join(root, "user-data");
	const agentDir = join(root, "agent");
	const agentNodeModules = join(agentDir, "npm", "node_modules");
	const cwd = join(root, "project");
	await Promise.all([
		mkdir(userDataDir, { recursive: true }),
		mkdir(agentNodeModules, { recursive: true }),
		mkdir(cwd, { recursive: true }),
	]);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("DRONE_KNOWLEDGE_DIR", join(userDataDir, "knowledge"));
	vi.stubEnv("DRONE_RESEARCH_WORKBENCH_ROOT", undefined);
	expect(scanInstalledPackages([agentNodeModules]).size).toBe(0);

	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "zero-domain-offline", tokensPerSecond: 0 });
	modelRuntime.registerNativeProvider(faux.provider);
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
	faux.setResponses([fauxAssistantMessage("Zero-domain host chat turn succeeded.")]);

	const backend = createBackend({
		userDataDir,
		projectTrust: false,
		permissionGates: false,
		harness: { recall: false },
		desktopIntegration: { appendSystemPrompt: [], additionalSkillPaths: [] },
	});
	backend.sessions.modelRuntime = modelRuntime;
	return { backend, faux, cwd };
}

describe("Wave D zero-domain host end-to-end smoke", () => {
	it("boots createBackend with zero domain plugins, completes one chat turn, and disposes cleanly", async () => {
		const { backend, faux, cwd } = await createZeroDomainFixture();
		const streamedText: string[] = [];
		let markIdle: (() => void) | undefined;
		const idle = new Promise<void>((resolve) => {
			markIdle = resolve;
		});
		const unsubscribe = backend.sessions.onEvent((_sessionId, event: SessionEvent) => {
			if (
				event.type === "message_update" &&
				event.assistantMessageEvent?.type === "text_delta" &&
				typeof event.assistantMessageEvent.delta === "string"
			) {
				streamedText.push(event.assistantMessageEvent.delta);
			}
			if (event.type === "agent_end") markIdle?.();
		});

		try {
			await backend.sessions.init();
			const meta = await backend.sessions.createSession({
				cwd,
				provider: faux.provider.id,
				modelId: faux.getModel().id,
			});
			const resources = await backend.sessions.getLoadedResources(meta.sessionId);
			expect(resources.extensionErrors).toEqual([]);
			const domainPlugins = (resources.hostPlugins ?? []).filter((pkg) =>
				pkg.name.startsWith("@gyoungwe/pi-"),
			);
			expect(domainPlugins).toEqual([]);

			await backend.sessions.prompt(meta.sessionId, "Confirm zero-domain chat loop works.");
			await idle;
			const messages = await backend.sessions.getSessionMessages(meta.sessionId);
			const assistantText = messages
				.filter((msg) => msg.role === "assistant")
				.map((msg) => msg.text)
				.join("");

			expect(faux.state.callCount).toBe(1);
			expect(streamedText.join("")).toContain("Zero-domain host chat turn succeeded.");
			expect(assistantText).toContain("Zero-domain host chat turn succeeded.");
			await expect(backend.knowledge.overview({ cwd })).rejects.toThrow(
				"Knowledge overview is unavailable: install the knowledge plugin",
			);
			await expect(backend.knowledge.notify("notice")).rejects.toThrow(
				"Knowledge UI events is unavailable: install the knowledge plugin",
			);
		} finally {
			unsubscribe();
			await backend.dispose();
		}
	});
});
