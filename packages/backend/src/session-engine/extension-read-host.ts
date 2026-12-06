import {
	createAgentSession,
	createEventBus,
	DefaultResourceLoader,
	type ExtensionToolContext,
	type InlineExtension,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

/**
 * App-level host for extension topics and host-controlled tool invocations (V2 知识与记忆页): one
 * hidden, in-memory session that loads the given extension entries, never prompts a model and owns
 * the event bus the host sends request topics on. Pages that have no chat session read/manage through it.
 */
export interface ExtensionReadHost {
	/** Emit `topic` with `payload` plus a `reply`; resolves with the single answer's result. */
	request(topic: string, payload: Readonly<Record<string, unknown>>): Promise<unknown>;
	/** Invoke a registered extension tool directly from the host (no LLM turn). */
	callTool(toolName: string, params: Readonly<Record<string, unknown>>, cwd?: string): Promise<unknown>;
	dispose(): Promise<void>;
}

export interface ExtensionReadHostOptions {
	readonly agentDir: string;
	/** Working directory of the hidden session (settings of that directory apply). */
	readonly cwd: string;
	/** Absolute extension entry paths (loaded in order). */
	readonly extensionPaths: readonly string[];
	/** Test seam: inline factories loaded alongside the paths. */
	readonly extensionFactories?: readonly InlineExtension[];
}

export async function openExtensionReadHost(options: ExtensionReadHostOptions): Promise<ExtensionReadHost> {
	const eventBus = createEventBus();
	const settingsManager = SettingsManager.create(options.cwd, options.agentDir);
	const resourceLoader = new DefaultResourceLoader({
		cwd: options.cwd,
		agentDir: options.agentDir,
		settingsManager,
		eventBus,
		noExtensions: true,
		additionalExtensionPaths: [...options.extensionPaths],
		extensionFactories: [...(options.extensionFactories ?? [])],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();
	const failed = resourceLoader.getExtensions().errors;
	if (failed.length) throw new Error(`Extension host failed to load: ${failed[0]?.error}`);
	const { session } = await createAgentSession({
		cwd: options.cwd,
		agentDir: options.agentDir,
		sessionManager: SessionManager.inMemory(options.cwd),
		settingsManager,
		resourceLoader,
		tools: [],
	});
	await session.extensionRunner?.emit({ type: "session_start", reason: "startup" });
	return {
		request: (topic, payload) => {
			const answers: Promise<unknown>[] = [];
			eventBus.emit(topic, { ...payload, reply: (answer: Promise<unknown>) => answers.push(answer) });
			if (answers.length !== 1)
				return Promise.reject(new Error(`${topic}: expected one answer, got ${answers.length}`));
			return Promise.resolve(answers[0]);
		},
		callTool: async (toolName, params, cwd) => {
			const runner = session.extensionRunner;
			const tool = runner?.getToolDefinition(toolName);
			if (!runner || !tool) {
				throw new Error(`Extension tool not registered: ${toolName}`);
			}
			const baseCtx = runner.createToolContext("host-ui", undefined);
			const ctx: ExtensionToolContext = { ...baseCtx, cwd: cwd ?? options.cwd, hasUI: false };
			const result = await tool.execute("host-ui", params, undefined, undefined, ctx);
			return result?.details ?? result;
		},
		dispose: async () => {
			await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		},
	};
}
