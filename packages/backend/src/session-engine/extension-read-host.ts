import {
	createAgentSession,
	createEventBus,
	DefaultResourceLoader,
	type InlineExtension,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

/**
 * App-level host for read-only extension topics (HOST-CUTOVER-PLAN §1 knowledge row): one hidden,
 * in-memory session that loads only the given read-only entries, never prompts a model and owns
 * the event bus the host sends request topics on. Pages that have no chat session read through it.
 */
export interface ExtensionReadHost {
	/** Emit `topic` with `payload` plus a `reply`; resolves with the single answer's result. */
	request(topic: string, payload: Readonly<Record<string, unknown>>): Promise<unknown>;
	dispose(): Promise<void>;
}

export interface ExtensionReadHostOptions {
	readonly agentDir: string;
	/** Working directory of the hidden session (settings of that directory apply). */
	readonly cwd: string;
	/** Absolute read-only entry paths. */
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
	if (failed.length) throw new Error(`Read-only extension failed to load: ${failed[0]?.error}`);
	const { session } = await createAgentSession({
		cwd: options.cwd,
		agentDir: options.agentDir,
		sessionManager: SessionManager.inMemory(options.cwd),
		settingsManager,
		resourceLoader,
		tools: [],
	});
	return {
		request: (topic, payload) => {
			const answers: Promise<unknown>[] = [];
			eventBus.emit(topic, { ...payload, reply: (answer: Promise<unknown>) => answers.push(answer) });
			if (answers.length !== 1)
				return Promise.reject(new Error(`${topic}: expected one answer, got ${answers.length}`));
			return Promise.resolve(answers[0]);
		},
		dispose: async () => {
			await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		},
	};
}
