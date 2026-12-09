const YOLO_MODE_ID = "yolo";
const DEFAULT_MODE_ID = "default";
const YOLO_MODE_NAME = "YOLO";
const MAX_TRACKED_SESSIONS = 256;

interface ModeEntryLike {
	id: string;
	name: string;
	[key: string]: unknown;
}
interface ModesStateLike {
	currentModeId: string;
	availableModes: ModeEntryLike[];
	[key: string]: unknown;
}
interface SelectValueLike {
	value: string;
	name: string;
	[key: string]: unknown;
}
interface SelectGroupLike {
	group: string;
	name: string;
	options: SelectValueLike[];
	[key: string]: unknown;
}
type SelectOptionItem = SelectValueLike | SelectGroupLike;
interface ConfigOptionLike {
	id: string;
	name: string;
	type: string;
	category?: string | null;
	currentValue?: unknown;
	options?: SelectOptionItem[];
	[key: string]: unknown;
}
interface SessionStateLike {
	modes?: ModesStateLike | null;
	configOptions?: ConfigOptionLike[] | null;
	[key: string]: unknown;
}
type RestoreSessionFn = (
	sessionId: string,
	cwd: string,
	mcpServers?: unknown[],
	signal?: AbortSignal,
) => Promise<SessionStateLike>;
interface NativeAcpConnectionLike {
	newSession?: (
		cwd: string,
		signal?: AbortSignal,
		mcpServers?: unknown[],
	) => Promise<SessionStateLike & { sessionId: string }>;
	loadSession?: RestoreSessionFn;
	resumeSession?: RestoreSessionFn;
	getSessionState?: (sessionId: string) => SessionStateLike;
	setMode?: (sessionId: string, modeId: string, signal?: AbortSignal) => Promise<void>;
	close?: () => Promise<void> | void;
	process?: { exited?: PromiseLike<unknown> };
}
interface SessionCompatState {
	virtualYolo: boolean;
	baselineMode: string | undefined;
	pendingVirtualYolo: boolean;
}

function isOptionGroup(item: SelectOptionItem): item is SelectGroupLike {
	return "options" in item && Array.isArray(item.options);
}

function findModeSelectorIndex(configOptions: readonly ConfigOptionLike[] | null | undefined): number {
	if (!Array.isArray(configOptions)) return -1;
	return configOptions.findIndex(
		(option) => option.type === "select" && (option.category === "mode" || option.id === "mode"),
	);
}

function selectorHasValue(selector: ConfigOptionLike, target: string): boolean {
	if (!Array.isArray(selector.options)) return false;
	return selector.options.some((entry) =>
		isOptionGroup(entry) ? entry.options.some((opt) => opt.value === target) : entry.value === target,
	);
}

function rawAdvertisesMode(state: SessionStateLike | null | undefined, modeId: string): boolean {
	if (!state || typeof state !== "object") return false;
	const idx = findModeSelectorIndex(state.configOptions);
	if (idx >= 0) {
		const selector = state.configOptions?.[idx];
		return selector ? selectorHasValue(selector, modeId) : false;
	}
	return Array.isArray(state.modes?.availableModes)
		? state.modes.availableModes.some((mode) => mode.id === modeId)
		: false;
}

function rawCurrentMode(state: SessionStateLike | null | undefined): string | undefined {
	if (!state || typeof state !== "object") return undefined;
	const idx = findModeSelectorIndex(state.configOptions);
	if (idx >= 0) {
		const current = state.configOptions?.[idx]?.currentValue;
		return typeof current === "string" ? current : undefined;
	}
	return typeof state.modes?.currentModeId === "string" ? state.modes.currentModeId : undefined;
}

function augmentModeSelector(selector: ConfigOptionLike, virtualYolo: boolean): ConfigOptionLike {
	const existing = Array.isArray(selector.options) ? selector.options : [];
	let options = existing;
	if (!selectorHasValue(selector, YOLO_MODE_ID)) {
		const first = existing[0];
		options =
			first && isOptionGroup(first)
				? [
						...existing,
						{
							group: YOLO_MODE_ID,
							name: YOLO_MODE_NAME,
							options: [{ value: YOLO_MODE_ID, name: YOLO_MODE_NAME }],
						},
					]
				: [...existing, { value: YOLO_MODE_ID, name: YOLO_MODE_NAME }];
	}
	return { ...selector, options, currentValue: virtualYolo ? YOLO_MODE_ID : selector.currentValue };
}

function augmentSessionState<T extends SessionStateLike>(state: T, virtualYolo: boolean): T {
	if (!state || typeof state !== "object" || rawAdvertisesMode(state, YOLO_MODE_ID)) return state;
	const next: SessionStateLike = { ...state };
	const idx = findModeSelectorIndex(state.configOptions);
	if (idx >= 0 && Array.isArray(state.configOptions)) {
		next.configOptions = state.configOptions.map((option, i) =>
			i === idx ? augmentModeSelector(option, virtualYolo) : option,
		);
	}
	if (state.modes && Array.isArray(state.modes.availableModes)) {
		const hasYolo = state.modes.availableModes.some((mode) => mode.id === YOLO_MODE_ID);
		next.modes = {
			...state.modes,
			currentModeId: virtualYolo ? YOLO_MODE_ID : state.modes.currentModeId,
			availableModes: hasYolo
				? state.modes.availableModes
				: [...state.modes.availableModes, { id: YOLO_MODE_ID, name: YOLO_MODE_NAME }],
		};
	} else if (idx < 0 && virtualYolo) {
		next.modes = {
			currentModeId: YOLO_MODE_ID,
			availableModes: [{ id: YOLO_MODE_ID, name: YOLO_MODE_NAME }],
		};
	}
	return next as T;
}

function resolveBaselineMode(state: SessionStateLike | null | undefined): string | undefined {
	return rawAdvertisesMode(state, DEFAULT_MODE_ID) ? DEFAULT_MODE_ID : rawCurrentMode(state);
}

function matchesBaselineMode(raw: SessionStateLike | null | undefined, entry: SessionCompatState): boolean {
	const rawCurrent = rawCurrentMode(raw);
	if (rawCurrent === undefined) return true;
	const expectedBaseline =
		entry.baselineMode ?? (rawAdvertisesMode(raw, DEFAULT_MODE_ID) ? DEFAULT_MODE_ID : undefined);
	return expectedBaseline === undefined || rawCurrent === expectedBaseline;
}

function touchCompatState(
	store: Map<string, SessionCompatState>,
	sessionId: string,
	entry: SessionCompatState,
): SessionCompatState {
	store.delete(sessionId);
	store.set(sessionId, entry);
	while (store.size > MAX_TRACKED_SESSIONS) {
		const oldest = store.keys().next().value;
		if (oldest === undefined) break;
		store.delete(oldest);
	}
	return entry;
}

function trackSessionState<S extends SessionStateLike>(
	compatBySession: Map<string, SessionCompatState>,
	sessionId: string,
	state: S,
): S {
	if (rawAdvertisesMode(state, YOLO_MODE_ID)) {
		compatBySession.delete(sessionId);
		return state;
	}
	const baselineMode = resolveBaselineMode(state);
	const current = rawCurrentMode(state);
	const virtualYolo = current === undefined || current === baselineMode;
	touchCompatState(compatBySession, sessionId, { virtualYolo, baselineMode, pendingVirtualYolo: false });
	return augmentSessionState(state, virtualYolo);
}

function createSetModeOverride(
	compatBySession: Map<string, SessionCompatState>,
	origSetMode: NonNullable<NativeAcpConnectionLike["setMode"]>,
	origGetSessionState: NativeAcpConnectionLike["getSessionState"],
) {
	return async (sessionId: string, modeId: string, signal?: AbortSignal): Promise<void> => {
		const raw = origGetSessionState ? origGetSessionState(sessionId) : undefined;
		const existing = compatBySession.get(sessionId);
		if (modeId === YOLO_MODE_ID && !rawAdvertisesMode(raw, YOLO_MODE_ID)) {
			const entry =
				existing ??
				touchCompatState(compatBySession, sessionId, {
					virtualYolo: false,
					baselineMode: resolveBaselineMode(raw),
					pendingVirtualYolo: false,
				});
			if (entry.baselineMode === undefined && rawAdvertisesMode(raw, DEFAULT_MODE_ID)) {
				entry.baselineMode = DEFAULT_MODE_ID;
			}
			const targetBaseline = entry.baselineMode;
			if (targetBaseline !== undefined && rawCurrentMode(raw) !== targetBaseline) {
				if (!rawAdvertisesMode(raw, targetBaseline)) {
					entry.virtualYolo = false;
					return;
				}
				entry.pendingVirtualYolo = true;
				try {
					await origSetMode(sessionId, targetBaseline, signal);
				} finally {
					entry.pendingVirtualYolo = false;
				}
			}
			const after = origGetSessionState ? origGetSessionState(sessionId) : undefined;
			entry.virtualYolo = !after || matchesBaselineMode(after, entry);
			return;
		}
		const prevVirtualYolo = existing?.virtualYolo ?? false;
		if (existing) {
			existing.virtualYolo = false;
			existing.pendingVirtualYolo = false;
		}
		try {
			await origSetMode(sessionId, modeId, signal);
		} catch (error) {
			if (existing && prevVirtualYolo) {
				const after = origGetSessionState ? origGetSessionState(sessionId) : undefined;
				if (!after || matchesBaselineMode(after, existing)) existing.virtualYolo = true;
			}
			throw error;
		}
		if (modeId === YOLO_MODE_ID) compatBySession.delete(sessionId);
	};
}

function buildNativeYoloOverrides(target: NativeAcpConnectionLike): Map<string | symbol, unknown> {
	const compatBySession = new Map<string, SessionCompatState>();
	const origGetSessionState =
		typeof target.getSessionState === "function" ? target.getSessionState.bind(target) : undefined;
	const clearOnExit = () => compatBySession.clear();
	if (target.process?.exited && typeof target.process.exited.then === "function") {
		void target.process.exited.then(clearOnExit, clearOnExit);
	}
	const overrides = new Map<string | symbol, unknown>();
	if (typeof target.newSession === "function") {
		const origNewSession = target.newSession.bind(target);
		overrides.set("newSession", async (cwd: string, signal?: AbortSignal, mcpServers?: unknown[]) => {
			const res = await origNewSession(cwd, signal, mcpServers);
			return typeof res?.sessionId === "string"
				? trackSessionState(compatBySession, res.sessionId, res)
				: res;
		});
	}
	for (const method of ["loadSession", "resumeSession"] as const) {
		const orig = target[method];
		if (typeof orig === "function") {
			const bound = orig.bind(target);
			overrides.set(
				method,
				async (sessionId: string, cwd: string, mcpServers?: unknown[], signal?: AbortSignal) =>
					trackSessionState(compatBySession, sessionId, await bound(sessionId, cwd, mcpServers, signal)),
			);
		}
	}
	if (origGetSessionState) {
		overrides.set("getSessionState", (sessionId: string) => {
			const raw = origGetSessionState(sessionId);
			const entry = compatBySession.get(sessionId);
			if (!entry) return raw;
			if (rawAdvertisesMode(raw, YOLO_MODE_ID)) {
				compatBySession.delete(sessionId);
				return raw;
			}
			const effectiveVirtualYolo =
				(entry.virtualYolo || entry.pendingVirtualYolo) && matchesBaselineMode(raw, entry);
			return augmentSessionState(raw, effectiveVirtualYolo);
		});
	}
	if (typeof target.setMode === "function") {
		overrides.set(
			"setMode",
			createSetModeOverride(compatBySession, target.setMode.bind(target), origGetSessionState),
		);
	}
	if (typeof target.close === "function") {
		const origClose = target.close.bind(target);
		overrides.set("close", async () => {
			try {
				return await origClose();
			} finally {
				compatBySession.clear();
			}
		});
	}
	return overrides;
}

function isNonConfigurableReadonlyOwn(obj: object, prop: string | symbol): boolean {
	const desc = Object.getOwnPropertyDescriptor(obj, prop);
	return Boolean(desc && !desc.configurable && !desc.writable && "value" in desc);
}

/**
 * Bridge native `agy acp --dangerously-skip-permissions` sessions with upstream `AntigravityRuntime`
 * when `permissionMode === "yolo"` without breaking `AntigravityAcpConnection` internal `this` semantics.
 */
export function enableNativeAgyYoloModeCompat<T>(conn: T): T {
	if (!conn || typeof conn !== "object") return conn;
	const target = conn as NativeAcpConnectionLike;
	const methods = ["newSession", "loadSession", "resumeSession", "getSessionState", "setMode"] as const;
	if (!methods.some((name) => typeof target[name] === "function")) return conn;

	const overrides = buildNativeYoloOverrides(target);
	return new Proxy(conn as object, {
		get(obj, prop) {
			if (isNonConfigurableReadonlyOwn(obj, prop)) return Reflect.get(obj, prop, obj);
			if (overrides.has(prop)) return overrides.get(prop);
			const value = Reflect.get(obj, prop, obj);
			return typeof value === "function" ? value.bind(obj) : value;
		},
		set(obj, prop, value) {
			if (overrides.has(prop)) {
				overrides.set(prop, value);
				return true;
			}
			return Reflect.set(obj, prop, value, obj);
		},
	}) as T;
}
