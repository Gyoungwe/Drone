const YOLO_MODE_ID = "yolo";
const DEFAULT_MODE_ID = "default";
const YOLO_MODE_NAME = "YOLO";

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

interface NewSessionResponseLike extends SessionStateLike {
	sessionId: string;
}

interface NativeAcpConnectionLike {
	newSession?: (cwd: string, signal?: AbortSignal, mcpServers?: unknown[]) => Promise<NewSessionResponseLike>;
	loadSession?: (
		sessionId: string,
		cwd: string,
		mcpServers?: unknown[],
		signal?: AbortSignal,
	) => Promise<SessionStateLike>;
	resumeSession?: (
		sessionId: string,
		cwd: string,
		mcpServers?: unknown[],
		signal?: AbortSignal,
	) => Promise<SessionStateLike>;
	getSessionState?: (sessionId: string) => SessionStateLike;
	setMode?: (sessionId: string, modeId: string, signal?: AbortSignal) => Promise<void>;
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
	for (const entry of selector.options) {
		if (isOptionGroup(entry)) {
			if (entry.options.some((opt) => opt.value === target)) return true;
		} else if (entry.value === target) {
			return true;
		}
	}
	return false;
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
	return {
		...selector,
		options,
		currentValue: virtualYolo ? YOLO_MODE_ID : selector.currentValue,
	};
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

function buildNativeYoloOverrides(target: NativeAcpConnectionLike): Map<string | symbol, unknown> {
	const virtualYoloBySession = new Map<string, boolean>();
	const origNewSession = target.newSession?.bind(target);
	const origLoadSession = target.loadSession?.bind(target);
	const origResumeSession = target.resumeSession?.bind(target);
	const origGetSessionState = target.getSessionState?.bind(target);
	const origSetMode = target.setMode?.bind(target);

	const trackSession = <S extends SessionStateLike>(sessionId: string, state: S): S => {
		if (rawAdvertisesMode(state, YOLO_MODE_ID)) {
			virtualYoloBySession.delete(sessionId);
			return state;
		}
		virtualYoloBySession.set(sessionId, true);
		return augmentSessionState(state, true);
	};

	const overrides = new Map<string | symbol, unknown>();
	if (origNewSession) {
		overrides.set("newSession", async (cwd: string, signal?: AbortSignal, mcpServers?: unknown[]) => {
			const res = await origNewSession(cwd, signal, mcpServers);
			return typeof res?.sessionId === "string" ? trackSession(res.sessionId, res) : res;
		});
	}
	if (origLoadSession) {
		overrides.set(
			"loadSession",
			async (sessionId: string, cwd: string, mcpServers?: unknown[], signal?: AbortSignal) =>
				trackSession(sessionId, await origLoadSession(sessionId, cwd, mcpServers, signal)),
		);
	}
	if (origResumeSession) {
		overrides.set(
			"resumeSession",
			async (sessionId: string, cwd: string, mcpServers?: unknown[], signal?: AbortSignal) =>
				trackSession(sessionId, await origResumeSession(sessionId, cwd, mcpServers, signal)),
		);
	}
	if (origGetSessionState) {
		overrides.set("getSessionState", (sessionId: string) => {
			const raw = origGetSessionState(sessionId);
			if (!virtualYoloBySession.has(sessionId) || rawAdvertisesMode(raw, YOLO_MODE_ID)) return raw;
			return augmentSessionState(raw, virtualYoloBySession.get(sessionId) === true);
		});
	}
	if (origSetMode) {
		overrides.set("setMode", async (sessionId: string, modeId: string, signal?: AbortSignal) => {
			const raw = origGetSessionState ? origGetSessionState(sessionId) : undefined;
			if (rawAdvertisesMode(raw, modeId)) {
				await origSetMode(sessionId, modeId, signal);
				if (modeId === YOLO_MODE_ID) virtualYoloBySession.delete(sessionId);
				else if (virtualYoloBySession.has(sessionId)) virtualYoloBySession.set(sessionId, false);
				return;
			}
			if (modeId === YOLO_MODE_ID) {
				if (rawCurrentMode(raw) !== DEFAULT_MODE_ID && rawAdvertisesMode(raw, DEFAULT_MODE_ID)) {
					await origSetMode(sessionId, DEFAULT_MODE_ID, signal);
				}
				virtualYoloBySession.set(sessionId, true);
				return;
			}
			await origSetMode(sessionId, modeId, signal);
			if (virtualYoloBySession.has(sessionId)) virtualYoloBySession.set(sessionId, false);
		});
	}
	return overrides;
}

/**
 * Bridge native `agy acp --dangerously-skip-permissions` sessions with upstream `AntigravityRuntime`
 * when `permissionMode === "yolo"`: native `agy acp` enforces full permissions via the process flag
 * and may omit `"yolo"` from advertised ACP modes. Uses a `Proxy` so internal `this.getSessionState`
 * calls inside `AntigravityAcpConnection` stay untouched while external callers see virtual `"yolo"`.
 */
export function enableNativeAgyYoloModeCompat<T>(conn: T): T {
	if (!conn || typeof conn !== "object") return conn;
	const target = conn as NativeAcpConnectionLike;
	const hasAnyMethod =
		typeof target.newSession === "function" ||
		typeof target.loadSession === "function" ||
		typeof target.resumeSession === "function" ||
		typeof target.getSessionState === "function" ||
		typeof target.setMode === "function";
	if (!hasAnyMethod) return conn;

	const overrides = buildNativeYoloOverrides(target);
	return new Proxy(conn as object, {
		get(obj, prop) {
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
