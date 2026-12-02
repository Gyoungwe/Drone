/**
 * 宿主在运行时临时拼进系统提示词、不进会话记录的块（目前只有记忆召回）。
 * Pi 把 before_agent_start 返回的 systemPrompt 当作本次运行的强制提示词，运行结束即丢，
 * 上下文构成（T734）只能从这里读到。按会话的 sessionManager 弱引用，会话释放即回收。
 */
export class ContextInjections {
	private readonly memory = new WeakMap<object, string>();

	recordMemory(sessionManager: object, block: string): void {
		if (block) this.memory.set(sessionManager, block);
		else this.memory.delete(sessionManager);
	}

	memoryBlock(sessionManager: object): string | undefined {
		return this.memory.get(sessionManager);
	}
}
