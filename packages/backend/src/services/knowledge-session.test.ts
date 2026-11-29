import { describe, expect, it, vi } from "vitest";
import { type KnowledgeSessionContext, KnowledgeSessionService } from "./knowledge-session";

function context(overrides: Partial<KnowledgeSessionContext> = {}): KnowledgeSessionContext {
	return {
		readOnly: false,
		streaming: false,
		...overrides,
	};
}

describe("KnowledgeSessionService", () => {
	it("owns setup and resume prompts behind a session-bound port", async () => {
		const prompt = vi.fn(async () => undefined);
		const service = new KnowledgeSessionService({
			getContext: () => context(),
			prompt,
		});

		await service.startSetup({ sessionId: "session-1", path: "/fixture/Vault" });
		await service.resumeCheck("session-1");

		expect(prompt).toHaveBeenNthCalledWith(1, "session-1", '/obsidian-setup {"vaultPath":"/fixture/Vault"}');
		expect(prompt).toHaveBeenNthCalledWith(
			2,
			"session-1",
			"请继续完成上一任务的知识库检查：重新准备导航，按需阅读 Wiki、检索并阅读实际引用来源，然后发布回答。不要把界面阅读当作模型已经阅读，也不要绕过失败的检查。",
		);
	});

	it.each([{ readOnly: true }, { streaming: true }])(
		"rejects setup while a session is busy or read-only: %o",
		async (state) => {
			const service = new KnowledgeSessionService({
				getContext: () => context(state),
				prompt: async () => undefined,
			});
			await expect(service.startSetup({ sessionId: "session-1" })).rejects.toThrow("current task");
		},
	);
});
