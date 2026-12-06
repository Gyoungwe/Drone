import { useCallback } from "react";
import { create } from "zustand";
import { readStorageString, writeStorageString } from "../lib/storage";
import { en } from "./en";
import { type Messages, zh } from "./zh";

export type Language = "zh" | "en";

const STORAGE_KEY = "drone.v2.lang";
const LEGACY_STORAGE_KEYS = ["pi-desktop.lang"] as const;
const dictionaries: Record<Language, Messages> = { zh, en };

/** 默认跟随系统语言（仅首期支持中/英，其他按英文处理） */
function detectLanguage(): Language {
	const saved = readStorageString(STORAGE_KEY, LEGACY_STORAGE_KEYS);
	if (saved === "zh" || saved === "en") return saved;
	const navLang = typeof navigator !== "undefined" ? navigator.language : "";
	return navLang.toLowerCase().startsWith("zh") ? "zh" : "en";
}

interface I18nStore {
	language: Language;
	setLanguage: (language: Language) => void;
}

/** 把界面语言同步给主进程/后端（UiStateSave IPC）：决定 Agent 回复语言规则与宿主文案。 */
export function syncLanguageToHost(language: Language): void {
	const pi = (
		globalThis as { window?: { pi?: { saveUiState?: (state: { language: Language }) => Promise<void> } } }
	).window?.pi;
	void pi?.saveUiState?.({ language })?.catch?.(() => undefined);
}

const initialLanguage = detectLanguage();
syncLanguageToHost(initialLanguage);

export const useI18nStore = create<I18nStore>((set) => ({
	language: initialLanguage,
	setLanguage: (language) => {
		writeStorageString(STORAGE_KEY, language);
		set({ language });
		syncLanguageToHost(language);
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
	const template = lookup(dictionaries[language], key) ?? key;
	if (!params) return template;
	return template.replaceAll(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`));
}

/** 组件内使用：const t = useT(); t("settings.title") / t("permission.queued", { count: 2 }) */
export function useT() {
	const language = useI18nStore((s) => s.language);
	return useCallback(
		(key: MessageKey, params?: Record<string, string | number>) => translate(language, key, params),
		[language],
	);
}
