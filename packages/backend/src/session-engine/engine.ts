import type { LocalLayaEndpoint } from "../decisions/local-laya-bridge";
import { LOCAL_LAYA_PROVIDER } from "../decisions/local-laya-runtime";
import { createLogger } from "../log";
import { registerAntigravityAcpProvider } from "./antigravity-acp";
import {
	type AgentSession,
	type CreateAgentSessionOptions,
	type CreateAgentSessionResult,
	createAgentSession,
	createProvider,
	getAgentDir,
	getSupportedThinkingLevels,
	type LoadExtensionsResult,
	ModelRuntime,
	ProjectTrustStore,
	SessionManager,
	typesafeSystemOneApi,
} from "./sdk";

const log = createLogger("session-engine");

/**
 * SDK boundary for session lifecycle operations.
 *
 * This class owns the runtime import and construction mechanics used by
 * SessionService. Keeping this boundary small lets the host compose
 * BackendServices without exposing the Pi SDK to callers.
 */
export class SessionEngine {
	private readonly disposals = new WeakMap<AgentSession, Promise<void>>();
	private modelRuntime: ModelRuntime | undefined;
	private modelPromise: Promise<ModelRuntime> | undefined;
	private localLayaEndpoint: LocalLayaEndpoint | null = null;
	private localLayaRegisteredKey: string | null | undefined = null;
	private localLayaSyncChain: Promise<void> = Promise.resolve();

	async getModelRuntime(): Promise<ModelRuntime> {
		if (this.modelRuntime) return this.modelRuntime;
		if (!this.modelPromise) {
			this.modelPromise = ModelRuntime.create()
				.then(async (runtime) => {
					try {
						await registerAntigravityAcpProvider(runtime);
					} catch (error) {
						log.error("failed to register antigravity-acp provider:", error);
						console.error("[session-engine] failed to register antigravity-acp provider:", error);
					}
					await this.applyLocalLayaProvider(runtime, this.localLayaEndpoint);
					return runtime;
				})
				.catch((error: unknown) => {
					this.modelPromise = undefined;
					throw error;
				});
		}
		this.modelRuntime = await this.modelPromise;
		return this.modelRuntime;
	}

	/** Synchronizes the built-in `laya-local` classifier provider on Pi's ModelRuntime. */
	async syncLocalLayaProvider(endpoint: LocalLayaEndpoint | null): Promise<void> {
		this.localLayaEndpoint = endpoint;
		const hadRuntime = this.modelRuntime !== undefined;
		const runtime = this.modelRuntime ?? (endpoint ? await this.getModelRuntime() : undefined);
		if (runtime) await this.applyLocalLayaProvider(runtime, hadRuntime ? endpoint : this.localLayaEndpoint);
	}

	private applyLocalLayaProvider(runtime: ModelRuntime, endpoint: LocalLayaEndpoint | null): Promise<void> {
		const run = this.localLayaSyncChain
			.catch(() => undefined)
			.then(() => this.doApplyLocalLayaProvider(runtime, endpoint));
		this.localLayaSyncChain = run.catch(() => undefined);
		return run;
	}

	private async doApplyLocalLayaProvider(
		runtime: ModelRuntime,
		endpoint: LocalLayaEndpoint | null,
	): Promise<void> {
		const nextKey = endpoint ? `${endpoint.baseUrl}\0${endpoint.apiKey}\0${endpoint.modelId}` : null;
		const hasRegistered = runtime.getRegisteredProviderIds().includes(LOCAL_LAYA_PROVIDER);
		if (!endpoint) {
			if (!hasRegistered && this.localLayaRegisteredKey === null) return;
			this.localLayaRegisteredKey = undefined;
			if (hasRegistered) {
				runtime.unregisterProvider(LOCAL_LAYA_PROVIDER);
				await runtime.refresh({ providers: [LOCAL_LAYA_PROVIDER], allowNetwork: false });
			}
			this.localLayaRegisteredKey = null;
			return;
		}
		if (nextKey === this.localLayaRegisteredKey && hasRegistered) return;
		this.localLayaRegisteredKey = undefined;
		runtime.registerNativeProvider(
			createProvider({
				id: LOCAL_LAYA_PROVIDER,
				name: "Local Laya",
				baseUrl: endpoint.baseUrl,
				auth: {
					apiKey: {
						name: "Local Laya loopback token",
						resolve: async ({ signal }) => {
							signal.throwIfAborted();
							return { auth: { apiKey: endpoint.apiKey }, source: "local-laya-loopback" };
						},
					},
				},
				models: [
					{
						type: "classifier",
						id: endpoint.modelId,
						name: endpoint.modelId,
						api: "typesafe-system-one",
						provider: LOCAL_LAYA_PROVIDER,
						baseUrl: endpoint.baseUrl,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 64_000,
					},
				],
				classifiers: {
					"typesafe-system-one": typesafeSystemOneApi(),
				},
			}),
		);
		await runtime.refresh({ providers: [LOCAL_LAYA_PROVIDER], allowNetwork: false });
		this.localLayaRegisteredKey = nextKey;
	}

	/** Session lifecycle operations stay behind the SDK boundary. */
	dispose(session: AgentSession): Promise<void> {
		const pending = this.disposals.get(session);
		if (pending) return pending;
		// Pi 1.1.0–1.7.0 dispose() does not emit shutdown. Start notification before
		// cancellation, but await both together: hooks may wait for aborted tools,
		// and tools may wait for UI/resources released by their shutdown hook.
		const disposal = Promise.resolve().then(async () => {
			const hookFailures: Error[] = [];
			// The official runner reports handler failures through onError and resolves emit().
			const unsubscribe = session.extensionRunner?.onError((error) => {
				if (error.event === "session_shutdown")
					hookFailures.push(new Error(`Extension shutdown failed: ${error.error}`));
			});
			const results = await Promise.allSettled([
				Promise.resolve().then(() =>
					session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" }),
				),
				Promise.resolve().then(() => session.abort()),
			]);
			unsubscribe?.();
			results.push(...(await Promise.allSettled([Promise.resolve().then(() => session.dispose())])));
			const failures = results.filter((result) => result.status === "rejected");
			if (failures.length || hookFailures.length)
				throw new AggregateError(
					[...hookFailures, ...failures.map((result) => result.reason)],
					"Session shutdown failed",
				);
		});
		this.disposals.set(session, disposal);
		return disposal;
	}

	abort(session: AgentSession): Promise<void> {
		return session.abort();
	}

	prompt(
		session: AgentSession,
		text: string,
		options?: Parameters<AgentSession["prompt"]>[1],
	): ReturnType<AgentSession["prompt"]> {
		return session.prompt(text, options);
	}

	/** Explicit extension dispatch never falls through to model input. */
	async command(
		session: AgentSession,
		name: string,
		args: string,
		signal: AbortSignal,
		assertCurrent: () => void,
	): Promise<void> {
		assertCurrent();
		const runner = session.extensionRunner;
		const command = runner.getCommand(name);
		if (!command) throw new Error(`Extension command unavailable: ${name}`);
		const source = runner.createCommandContext();
		const sourceSignal = source.signal;
		const commandSignal = sourceSignal ? AbortSignal.any([signal, sourceSignal]) : signal;
		const check = () => {
			assertCurrent();
			if (session.extensionRunner !== runner) throw new Error("Session commands changed during execution");
		};
		// Preserve the SDK lazy context getters; idle commands have no agent-run signal.
		const context = new Proxy(source, {
			get(target, property, receiver) {
				check();
				return property === "signal" ? commandSignal : Reflect.get(target, property, receiver);
			},
		});
		const waitForIdle = context.waitForIdle;
		context.waitForIdle = async () => {
			await waitForIdle();
			check();
		};
		try {
			await command.handler(args, context);
		} catch (error) {
			runner.emitError({
				extensionPath: `command:${name}`,
				event: "command",
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
		check();
	}

	clearQueue(session: AgentSession): ReturnType<AgentSession["clearQueue"]> {
		return session.clearQueue();
	}

	steer(
		session: AgentSession,
		text: string,
		images?: Parameters<AgentSession["steer"]>[1],
	): ReturnType<AgentSession["steer"]> {
		return session.steer(text, images);
	}

	followUp(
		session: AgentSession,
		text: string,
		images?: Parameters<AgentSession["followUp"]>[1],
	): ReturnType<AgentSession["followUp"]> {
		return session.followUp(text, images);
	}

	setModel(session: AgentSession, model: Parameters<AgentSession["setModel"]>[0]): Promise<void> {
		return session.setModel(model);
	}

	setThinkingLevel(session: AgentSession, level: Parameters<AgentSession["setThinkingLevel"]>[0]): void {
		session.setThinkingLevel(level);
	}

	compact(session: AgentSession, customInstructions?: string): ReturnType<AgentSession["compact"]> {
		return session.compact(customInstructions);
	}

	reload(session: AgentSession): ReturnType<AgentSession["reload"]> {
		return session.reload();
	}

	/** 项目信任改了之后重载会话：session.reload() 保留旧的信任态，先写入新值再重载资源 */
	reloadWithTrust(session: AgentSession, trusted: boolean): ReturnType<AgentSession["reload"]> {
		session.settingsManager.setProjectTrusted(trusted);
		return session.reload();
	}

	setSessionName(session: AgentSession, name: string): void {
		session.setSessionName(name);
	}

	exportHtml(session: AgentSession): ReturnType<AgentSession["exportToHtml"]> {
		return session.exportToHtml();
	}

	async exportJsonl(session: AgentSession): Promise<string> {
		return session.exportToJsonl();
	}

	async create(
		cwd: string,
		options: Omit<CreateAgentSessionOptions, "cwd" | "modelRuntime" | "sessionManager">,
		runtime?: ModelRuntime,
	): Promise<CreateAgentSessionResult> {
		return createAgentSession({
			cwd,
			modelRuntime: runtime ?? (await this.getModelRuntime()),
			sessionManager: SessionManager.create(cwd),
			...options,
		});
	}

	async open(
		filePath: string,
		options: Omit<CreateAgentSessionOptions, "modelRuntime" | "sessionManager"> = {},
		runtime?: ModelRuntime,
	): Promise<CreateAgentSessionResult> {
		return createAgentSession({
			modelRuntime: runtime ?? (await this.getModelRuntime()),
			sessionManager: SessionManager.open(filePath),
			...options,
		});
	}

	createManager(cwd: string): SessionManager {
		return SessionManager.create(cwd);
	}

	openManager(filePath: string, sessionDir?: string): SessionManager {
		return SessionManager.open(filePath, sessionDir);
	}

	/** 把会话完整历史分叉到另一个工作目录（落在该目录的默认会话目录），返回新会话文件路径 */
	forkToCwd(sourceFile: string, targetCwd: string): string {
		const file = SessionManager.forkFrom(sourceFile, targetCwd).getSessionFile();
		if (!file) throw new Error(`Fork into ${targetCwd} produced no session file`);
		return file;
	}

	list(cwd: string): ReturnType<typeof SessionManager.list> {
		return SessionManager.list(cwd);
	}

	listAll(): ReturnType<typeof SessionManager.listAll> {
		return SessionManager.listAll();
	}
}

export type { AgentSession, CreateAgentSessionOptions, CreateAgentSessionResult, LoadExtensionsResult };
export { getAgentDir, getSupportedThinkingLevels, ModelRuntime, ProjectTrustStore, SessionManager };
