import { pathToFileURL } from "node:url";
import { classifyTypesafeSystemOne, type ExtensionAPI, type ExtensionFactory } from "../session-engine/sdk";

export interface LayaEndpoint {
	readonly baseUrl: string;
	readonly apiKey: string;
	readonly modelId: string;
}

export interface HostLayaLike {
	resolveActiveEndpoint?(): Promise<LayaEndpoint | null>;
	getWorkerPid?(): number | null;
	dispose(): Promise<void>;
}

export interface HostFastbrainLike {
	readonly localLaya: HostLayaLike;
	readonly decisionModel: {
		decide?(request: { question: string; input: Record<string, unknown> }): Promise<unknown>;
	};
}

/**
 * Host-level singleton coordinator for `laya-local` worker access.
 * Serializes concurrent cold-start endpoint resolution and guarantees at most 1 active worker
 * process is spawned across all sessions in the host.
 */
export class HostLayaWorkerPool {
	private inFlightResolve: Promise<LayaEndpoint | null> | null = null;
	private activeTasks = 0;
	private waitQueue: Array<() => void> = [];
	private readonly maxConcurrency: number;

	constructor(
		private readonly localLaya: HostLayaLike,
		options: { readonly maxConcurrency?: number } = {},
	) {
		this.maxConcurrency = Math.max(1, options.maxConcurrency ?? 1);
	}

	/** Resolve the single host Laya endpoint, coalescing concurrent cold-start callers. */
	resolveEndpoint(): Promise<LayaEndpoint | null> {
		const resolver = this.localLaya.resolveActiveEndpoint;
		if (typeof resolver !== "function") return Promise.resolve(null);
		if (!this.inFlightResolve) {
			this.inFlightResolve = resolver.call(this.localLaya).finally(() => {
				this.inFlightResolve = null;
			});
		}
		return this.inFlightResolve;
	}

	/** Run an inference task against the singleton worker, queuing concurrent requests cleanly. */
	async runExclusive<T>(task: (endpoint: LayaEndpoint) => Promise<T>): Promise<T> {
		await this.acquireSlot();
		try {
			const endpoint = await this.resolveEndpoint();
			if (!endpoint) throw new Error("Classifier unavailable");
			return await task(endpoint);
		} finally {
			this.releaseSlot();
		}
	}

	getWorkerPid(): number | null {
		return this.localLaya.getWorkerPid?.() ?? null;
	}

	async dispose(): Promise<void> {
		this.inFlightResolve = null;
		await this.localLaya.dispose();
	}

	private acquireSlot(): Promise<void> {
		if (this.activeTasks < this.maxConcurrency) {
			this.activeTasks += 1;
			return Promise.resolve();
		}
		return new Promise((resolve) => {
			this.waitQueue.push(() => {
				this.activeTasks += 1;
				resolve();
			});
		});
	}

	private releaseSlot(): void {
		this.activeTasks = Math.max(0, this.activeTasks - 1);
		const next = this.waitQueue.shift();
		if (next) next();
	}
}

const poolsByFastbrain = new WeakMap<HostFastbrainLike, HostLayaWorkerPool>();

/** Return the process-wide `HostLayaWorkerPool` singleton bound to a host `fastbrain` instance. */
export function sharedLayaPoolFor(fastbrain: HostFastbrainLike): HostLayaWorkerPool {
	let pool = poolsByFastbrain.get(fastbrain);
	if (!pool) {
		pool = new HostLayaWorkerPool(fastbrain.localLaya);
		poolsByFastbrain.set(fastbrain, pool);
	}
	return pool;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
	Boolean(v) && typeof v === "object" && !Array.isArray(v);

function wrapLayaProviderConfig(
	config: Record<string, unknown>,
	pool: HostLayaWorkerPool,
): Record<string, unknown> {
	if (config.id !== "laya-local") return config;
	const classifiers = isObj(config.classifiers) ? config.classifiers : undefined;
	const sysOne =
		classifiers && isObj(classifiers["typesafe-system-one"]) ? classifiers["typesafe-system-one"] : undefined;
	if (!sysOne || typeof sysOne.classify !== "function") return config;

	return {
		...config,
		classifiers: {
			...classifiers,
			"typesafe-system-one": {
				...sysOne,
				classify: (model: Record<string, unknown>, context: unknown, options?: { signal?: AbortSignal }) =>
					pool.runExclusive((ep) =>
						classifyTypesafeSystemOne(
							{ ...model, id: ep.modelId, baseUrl: ep.baseUrl, headers: undefined } as never,
							context as never,
							{
								signal: options?.signal,
								apiKey: ep.apiKey,
								maxRetries: 0,
								fetch: (url: string | URL, init?: RequestInit) => fetch(url, { ...init, redirect: "error" }),
							} as never,
						),
					),
			},
		},
	};
}

/**
 * Wrap `@gyoungwe/pi-fastbrain`'s session extension factory so every session reuses the host's
 * singleton `LayaWorkerPool` instead of spawning its own per-session `laya-local-worker.mjs` process.
 */
export function wrapFastbrainExtensionWithSharedLaya(
	originalFactory: ExtensionFactory,
	fastbrain: HostFastbrainLike,
): ExtensionFactory {
	const pool = sharedLayaPoolFor(fastbrain);
	return (pi: ExtensionAPI) => {
		const proxyEvents = new Proxy(pi.events, {
			get(target, prop, receiver) {
				if (prop === "on") {
					return (channel: string, handler: (raw: unknown) => void) => {
						if (
							channel === "pi-fastbrain:decide/v1" &&
							typeof fastbrain.decisionModel.decide === "function"
						) {
							const hostDecide = fastbrain.decisionModel.decide.bind(fastbrain.decisionModel);
							return target.on(channel, (raw: unknown) => {
								if (
									!isObj(raw) ||
									typeof raw.question !== "string" ||
									!isObj(raw.input) ||
									typeof raw.answer !== "function"
								) {
									return;
								}
								raw.answer(hostDecide({ question: raw.question, input: raw.input }));
							});
						}
						return target.on(channel, handler);
					};
				}
				return Reflect.get(target, prop, receiver);
			},
		});

		const proxyPi = new Proxy(pi, {
			get(target, prop, receiver) {
				if (prop === "events") return proxyEvents;
				if (prop === "registerProvider") {
					return (providerConfig: Record<string, unknown>) =>
						target.registerProvider(wrapLayaProviderConfig(providerConfig, pool) as never);
				}
				return Reflect.get(target, prop, receiver);
			},
		});

		return originalFactory(proxyPi);
	};
}

const FASTBRAIN_MAIN_ENTRY_RE = /(?:^|[\\/])@gyoungwe[\\/]pi-fastbrain[\\/]dist[\\/]index\.(?:mjs|js|ts)$/u;

export function isFastbrainMainExtensionPath(filePath: string): boolean {
	return FASTBRAIN_MAIN_ENTRY_RE.test(filePath);
}

/**
 * Decorate `extensionFactoryForPath` so any session loading `@gyoungwe/pi-fastbrain/dist/index.mjs`
 * automatically routes `laya-local` inference and `decide/v1` through the host's singleton Laya pool.
 */
export function decorateExtensionFactoryForSharedLaya(
	baseFactory:
		| ((path: string) => Promise<ExtensionFactory | undefined> | ExtensionFactory | undefined)
		| undefined,
	getHostFastbrain: () => HostFastbrainLike | undefined,
): (path: string) => Promise<ExtensionFactory | undefined> {
	return async (filePath: string) => {
		if (baseFactory) {
			const overridden = await baseFactory(filePath);
			if (overridden) return overridden;
		}
		if (!isFastbrainMainExtensionPath(filePath)) return undefined;
		const hostFastbrain = getHostFastbrain();
		if (!hostFastbrain) return undefined;
		try {
			const mod = (await import(pathToFileURL(filePath).href)) as { default?: unknown };
			if (typeof mod.default !== "function") return undefined;
			return wrapFastbrainExtensionWithSharedLaya(mod.default as ExtensionFactory, hostFastbrain);
		} catch {
			return undefined;
		}
	};
}

/** Return `options` with `desktopIntegration.extensionFactoryForPath` decorated for shared host Laya. */
export function withSharedLayaDesktopIntegration<
	T extends {
		desktopIntegration?: {
			extensionFactoryForPath?: (
				path: string,
			) => Promise<ExtensionFactory | undefined> | ExtensionFactory | undefined;
		};
	},
>(options: T, getHostFastbrain: () => HostFastbrainLike | undefined): T {
	if (!options.desktopIntegration || !getHostFastbrain()) return options;
	return {
		...options,
		desktopIntegration: {
			...options.desktopIntegration,
			extensionFactoryForPath: decorateExtensionFactoryForSharedLaya(
				options.desktopIntegration.extensionFactoryForPath,
				getHostFastbrain,
			),
		},
	};
}
