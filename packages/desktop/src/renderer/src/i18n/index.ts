import { useCallback } from "react";
import { create } from "zustand";
import { readStorageString, writeStorageString } from "../lib/storage";
import type { Messages } from "./zh";

export type Language = "zh" | "en";

const STORAGE_KEY = "drone.v2.lang";
const LEGACY_STORAGE_KEYS = ["pi-desktop.lang"] as const;

type PreloadGlobal = typeof globalThis & {
	__DRONE_I18N_PRELOAD__?: Partial<Record<Language, Messages>>;
};

const preloaded = (globalThis as PreloadGlobal).__DRONE_I18N_PRELOAD__;
const dictionaries: Partial<Record<Language, Messages>> = preloaded ? { ...preloaded } : {};
const pendingLoads: Partial<Record<Language, Promise<Messages>>> = {};

/** 默认跟随系统语言（仅首期支持中/英，其他按英文处理） */
function detectLanguage(): Language {
	const saved = readStorageString(STORAGE_KEY, LEGACY_STORAGE_KEYS);
	if (saved === "zh" || saved === "en") return saved;
	const navLang = typeof navigator !== "undefined" ? navigator.language : "";
	return navLang.toLowerCase().startsWith("zh") ? "zh" : "en";
}

interface I18nStore {
	language: Language;
	loadedRevision: number;
	setLanguage: (language: Language) => void;
}

/** 把界面语言同步给主进程/后端（UiStateSave IPC）：决定 Agent 回复语言规则与宿主文案。 */
export function syncLanguageToHost(language: Language): void {
	const pi = (
		globalThis as { window?: { pi?: { saveUiState?: (state: { language: Language }) => Promise<void> } } }
	).window?.pi;
	void pi?.saveUiState?.({ language })?.catch?.(() => undefined);
}

/** 按需动态加载指定语言字典并缓存；加载完成后递增 loadedRevision 通知订阅组件刷新。 */
export function loadLanguage(language: Language): Promise<Messages> {
	const cached = dictionaries[language];
	if (cached) return Promise.resolve(cached);
	const inflight = pendingLoads[language];
	if (inflight) return inflight;
	const loader =
		language === "zh" ? import("./zh").then((mod) => mod.zh) : import("./en").then((mod) => mod.en);
	const task = loader.then(
		(messages) => {
			dictionaries[language] = messages;
			delete pendingLoads[language];
			useI18nStore.setState((s) => ({ loadedRevision: s.loadedRevision + 1 }));
			return messages;
		},
		(err: unknown) => {
			delete pendingLoads[language];
			throw err;
		},
	);
	pendingLoads[language] = task;
	return task;
}

export function isLanguageLoaded(language: Language): boolean {
	return dictionaries[language] !== undefined;
}

/** 首帧渲染前预加载当前激活语言字典，确保零闪烁。 */
export function initI18n(): Promise<Messages> {
	return loadLanguage(useI18nStore.getState().language);
}

const initialLanguage = detectLanguage();
syncLanguageToHost(initialLanguage);

export const useI18nStore = create<I18nStore>((set) => ({
	language: initialLanguage,
	loadedRevision: 0,
	setLanguage: (language) => {
		writeStorageString(STORAGE_KEY, language);
		set({ language });
		syncLanguageToHost(language);
		if (!dictionaries[language]) {
			void loadLanguage(language).catch(() => undefined);
		}
	},
}));

type DotKeys<T, Prefix extends string = ""> = {
	[K in keyof T & string]: T[K] extends string ? `${Prefix}${K}` : DotKeys<T[K], `${Prefix}${K}.`>;
}[keyof T & string];

export type MessageKey = DotKeys<Messages>;

function lookup(messages: unknown, key: string): string | null {
	let node: unknown = messages;
	for (const part of key.split(".")) {
		if (!node || typeof node !== "object") return null;
		node = (node as Record<string, unknown>)[part];
		if (node === undefined) return null;
	}
	return typeof node === "string" ? node : null;
}

export function translate(
	language: Language,
	key: MessageKey,
	params?: Record<string, string | number>,
): string {
	const fallbackLang: Language = language === "zh" ? "en" : "zh";
	const dict = dictionaries[language] ?? dictionaries[fallbackLang];
	const template = lookup(dict, key) ?? key;
	if (!params) return template;
	return template.replaceAll(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`));
}

/** 组件内使用：const t = useT(); t("settings.title") / t("permission.queued", { count: 2 }) */
export function useT() {
	const language = useI18nStore((s) => s.language);
	const loadedRevision = useI18nStore((s) => s.loadedRevision);
	return useCallback(
		(key: MessageKey, params?: Record<string, string | number>) => {
			void loadedRevision;
			return translate(language, key, params);
		},
		[language, loadedRevision],
	);
}

const DECISION_FALLBACK_KEYS: Readonly<Record<string, MessageKey>> = {
	"low-confidence": "decisionFallback.lowConfidence",
	malformed: "decisionFallback.malformed",
	timeout: "decisionFallback.timeout",
	"http-error": "decisionFallback.httpError",
	network: "decisionFallback.network",
	"circuit-open": "decisionFallback.circuitOpen",
	disabled: "decisionFallback.disabled",
	"no-key": "decisionFallback.noKey",
	"local-not-installed": "decisionFallback.localNotInstalled",
	aborted: "decisionFallback.aborted",
};

/** 将决策回退原因码映射为当前语言的可读文案；未知原因码安全回落原串。 */
export function decisionFallbackReasonLabel(
	reason: string,
	t: (key: MessageKey, params?: Record<string, string | number>) => string,
): string {
	const key = DECISION_FALLBACK_KEYS[reason];
	return key ? t(key) : reason;
}
