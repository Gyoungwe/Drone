/** Read-only session facts needed by the knowledge management boundary. */
export interface KnowledgeSessionContext {
	readOnly: boolean;
	streaming: boolean;
}

export interface KnowledgeSessionServiceDependencies {
	getContext(sessionId: string): KnowledgeSessionContext | undefined;
	prompt(sessionId: string, text: string): Promise<unknown>;
}

export interface KnowledgeSessionServicePort {
	startSetup(input: { sessionId: string; path?: string }): Promise<void>;
	resumeCheck(sessionId: string): Promise<void>;
}

/** Session-bound knowledge actions kept outside the compatibility façade. */
export class KnowledgeSessionService implements KnowledgeSessionServicePort {
	constructor(private readonly deps: KnowledgeSessionServiceDependencies) {}

	async startSetup(input: { sessionId: string; path?: string }): Promise<void> {
		const context = this.requireContext(input.sessionId);
		if (context.readOnly || context.streaming)
			throw new Error("Wait for the current task to finish before setup");
		if (input.path && (typeof input.path !== "string" || input.path.length > 4096))
			throw new Error("Invalid Vault path");
		const args = input.path ? JSON.stringify({ vaultPath: input.path }) : "";
		await this.deps.prompt(input.sessionId, `/obsidian-setup ${args}`);
	}

	async resumeCheck(sessionId: string): Promise<void> {
		const context = this.requireContext(sessionId);
		if (context.readOnly || context.streaming) throw new Error("Wait for the current task to finish");
		await this.deps.prompt(
			sessionId,
			"请继续完成上一任务的知识库检查：重新准备导航，按需阅读 Wiki、检索并阅读实际引用来源，然后发布回答。不要把界面阅读当作模型已经阅读，也不要绕过失败的检查。",
		);
	}

	private requireContext(sessionId: string): KnowledgeSessionContext {
		const context = this.deps.getContext(sessionId);
		if (!context) throw new Error(`Session not found: ${sessionId}`);
		return context;
	}
}
