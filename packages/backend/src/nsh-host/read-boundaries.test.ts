import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@drone/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { ModelSettingsService } from "../settings/models";
import { bridgeBackendEvents } from "./events-bridge";
import { createKnowledgeHandlers } from "./handlers/knowledge";
import { modelCatalog } from "./handlers/models";
import type { NshHostContext } from "./types";

async function context(): Promise<NshHostContext> {
	const cwd = await mkdtemp(join(tmpdir(), "read-rpc-"));
	onTestFinished(() => rm(cwd, { recursive: true, force: true }));
	return {
		backend: {},
		agentDir: join(cwd, "agent"),
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		emitEvent: vi.fn(),
	};
}

it("projects legacy partial and fully hidden providers without writing on provider switches", async () => {
	const ctx = await context();
	const models = new ModelSettingsService(join(ctx.agentDir, "prefs.json"));
	await models.setModelHidden("first", "b", true);
	await models.setModelsHidden("second", ["a", "b"], true);
	const writeModels = vi.spyOn(models, "setModelsHidden");
	const writeProvider = vi.spyOn(models, "setProviderHidden");
	let provider = "first";
	ctx.backend.models = models;
	ctx.backend.settings = {
		listProviders: async () => [
			{
				id: provider,
				name: provider,
				custom: true,
				configured: true,
				models: ["a", "b"].map((id) => ({ id, name: id })),
			},
		],
	} as NonNullable<NshHostContext["backend"]["settings"]>;
	const { listModels } = modelCatalog(ctx);
	for (const id of ["first", "second", "first"]) {
		provider = id;
		const enabled = (await listModels()).map((model) => model.enabled);
		expect.soft(enabled).toEqual([id === "first", false]);
	}
	expect(writeModels).not.toHaveBeenCalled();
	expect(writeProvider).not.toHaveBeenCalled();
});

it("forwards each derived evaporation delta exactly once", () => {
	const emit = vi.fn();
	const sessions = {
		onEvent(listener: (id: string, event: SessionEvent) => void) {
			for (const count of [2, 3]) listener("session", { type: "context_evaporated", count });
			return () => undefined;
		},
	};
	bridgeBackendEvents({ sessions: sessions as NonNullable<NshHostContext["backend"]["sessions"]> }, emit)();
	expect(emit.mock.calls).toEqual(
		[2, 3].map((count) => [{ type: "context_evaporated", sessionId: "session", count }]),
	);
});

async function vault() {
	const ctx = await context();
	const root = join(ctx.defaultCwd, "vault");
	const handlers = createKnowledgeHandlers(ctx);
	await handlers["knowledge.bindVault"]?.({ path: root });
	return {
		root,
		search: () => handlers["knowledge.search"]?.("needle"),
		read: () => handlers["knowledge.read"]?.("note.md"),
	};
}

it("budgets escaped Markdown frames and keeps ordinary full reads", async () => {
	const { root, read, search } = await vault();
	const path = join(root, "note.md");
	const content = `${"文".repeat(5000)}needle`;
	await writeFile(path, content);
	expect(await read()).toMatchObject({ content });
	const results = JSON.stringify(await search());
	expect(results).toContain("needle");
	expect.soft(Buffer.byteLength(results)).toBeLessThan(4096);
	await writeFile(path, `needle${"\0".repeat(1500000)}`);
	await expect(read()).rejects.toMatchObject({ code: "INVALID_FILE" });
	await writeFile(path, "x".repeat(8 * 1024 * 1024 + 1));
	await expect(read()).rejects.toMatchObject({ code: "INVALID_FILE" });
	await expect(search()).rejects.toMatchObject({ code: "INVALID_FILE" });
});

it("caps serialized search bytes and hit count while skipping hidden and linked directories", async () => {
	const { root, search } = await vault();
	const hidden = join(root, ".private");
	await mkdir(hidden);
	await writeFile(join(hidden, "private.md"), "needle");
	await symlink(hidden, join(root, "linked"), "junction");
	expect(await search()).toEqual([]);
	for (const body of ["needle", `needle${"\0文".repeat(2000)}`]) {
		await Promise.all(Array.from({ length: 110 }, (_, index) => writeFile(join(root, `${index}.md`), body)));
		const hits = await search();
		expect((hits as unknown[]).length).toBeGreaterThan(0);
		expect.soft((hits as unknown[]).length).toBeLessThanOrEqual(100);
		expect.soft(Buffer.byteLength(JSON.stringify(hits))).toBeLessThanOrEqual(128 * 1024);
	}
});
