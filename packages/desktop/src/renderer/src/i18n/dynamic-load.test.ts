import { afterEach, describe, expect, it, vi } from "vitest";
import type { Messages } from "./zh";

type PreloadGlobal = typeof globalThis & {
	__DRONE_I18N_PRELOAD__?: Partial<Record<"zh" | "en", Messages>>;
};

const savedPreload = (globalThis as PreloadGlobal).__DRONE_I18N_PRELOAD__;

afterEach(() => {
	(globalThis as PreloadGlobal).__DRONE_I18N_PRELOAD__ = savedPreload;
	vi.unstubAllGlobals();
	vi.resetModules();
});

function stubLocale(locale: string) {
	const store = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => store.set(key, value),
	});
	vi.stubGlobal("navigator", { language: locale });
	vi.stubGlobal("window", {});
}

describe("i18n dynamic dictionary loading", () => {
	it("loads only the active language on initI18n and dynamically loads the other on switch", async () => {
		delete (globalThis as PreloadGlobal).__DRONE_I18N_PRELOAD__;
		stubLocale("zh-CN");
		vi.resetModules();

		const mod = await import("./index");
		expect(mod.isLanguageLoaded("zh")).toBe(false);
		expect(mod.isLanguageLoaded("en")).toBe(false);

		await mod.initI18n();
		expect(mod.isLanguageLoaded("zh")).toBe(true);
		expect(mod.isLanguageLoaded("en")).toBe(false);
		expect(mod.translate("zh", "common.cancel")).toBe("取消");

		// Calling loadLanguage again returns cached promise/dictionary without error
		const revBefore = mod.useI18nStore.getState().loadedRevision;
		await mod.loadLanguage("zh");
		expect(mod.useI18nStore.getState().loadedRevision).toBe(revBefore);

		// Switching language triggers dynamic load of en and bumps revision
		mod.useI18nStore.getState().setLanguage("en");
		await mod.loadLanguage("en");
		expect(mod.isLanguageLoaded("en")).toBe(true);
		expect(mod.translate("en", "common.cancel")).toBe("Cancel");
		expect(mod.useI18nStore.getState().loadedRevision).toBeGreaterThan(revBefore);
	});

	it("preserves active language on rapid zh -> en -> zh switching when en resolves late", async () => {
		delete (globalThis as PreloadGlobal).__DRONE_I18N_PRELOAD__;
		stubLocale("zh-CN");
		vi.resetModules();

		const actualEn = (await vi.importActual<{ en: Messages }>("./en")).en;
		const enDeferred = Promise.withResolvers<{ en: Messages }>();
		vi.doMock("./en", () => enDeferred.promise);

		try {
			const mod = await import("./index");
			await mod.initI18n();
			expect(mod.useI18nStore.getState().language).toBe("zh");

			// Rapid toggle zh -> en -> zh before en finishes loading
			mod.useI18nStore.getState().setLanguage("en");
			mod.useI18nStore.getState().setLanguage("zh");
			expect(mod.useI18nStore.getState().language).toBe("zh");

			enDeferred.resolve({ en: actualEn });
			await mod.loadLanguage("en");

			// Late-resolving en must not overwrite active zh language
			expect(mod.useI18nStore.getState().language).toBe("zh");
			expect(mod.translate(mod.useI18nStore.getState().language, "common.cancel")).toBe("取消");
			expect(mod.isLanguageLoaded("en")).toBe(true);
		} finally {
			vi.doUnmock("./en");
		}
	});

	it("evicts failed pendingLoads entry so a subsequent loadLanguage retry succeeds", async () => {
		delete (globalThis as PreloadGlobal).__DRONE_I18N_PRELOAD__;
		stubLocale("zh-CN");
		vi.resetModules();

		const actualEn = (await vi.importActual<{ en: Messages }>("./en")).en;
		let failOnce = true;
		vi.doMock("./en", () => ({
			get en() {
				if (failOnce) {
					failOnce = false;
					throw new Error("chunk load error");
				}
				return actualEn;
			},
		}));

		try {
			const mod = await import("./index");
			await mod.initI18n();
			await expect(mod.loadLanguage("en")).rejects.toThrow("chunk load error");
			expect(mod.isLanguageLoaded("en")).toBe(false);

			// Retry on the SAME module instance must re-run instead of returning a poisoned rejected promise
			await expect(mod.loadLanguage("en")).resolves.toBe(actualEn);
			expect(mod.isLanguageLoaded("en")).toBe(true);
		} finally {
			vi.doUnmock("./en");
		}
	});
});
