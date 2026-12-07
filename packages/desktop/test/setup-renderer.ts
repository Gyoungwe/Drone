import { en } from "../src/renderer/src/i18n/en";
import { type Messages, zh } from "../src/renderer/src/i18n/zh";

// Preload both i18n dictionaries in Vitest so 250+ renderer tests render synchronously without
// calling initI18n(), while production bundles keep zh/en strictly behind dynamic import().
(
	globalThis as typeof globalThis & { __DRONE_I18N_PRELOAD__?: Partial<Record<"zh" | "en", Messages>> }
).__DRONE_I18N_PRELOAD__ = { zh, en };

// Shared jsdom renderer test setup: provide default window.matchMedia stub so individual
// test files don't repeat Object.defineProperty(window, "matchMedia", ...) boilerplate.
if (typeof window !== "undefined" && typeof window.matchMedia !== "function") {
	Object.defineProperty(window, "matchMedia", {
		writable: true,
		configurable: true,
		value: (query: string) => ({
			matches: false,
			media: query,
			onchange: null,
			addListener: () => undefined,
			removeListener: () => undefined,
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
			dispatchEvent: () => false,
		}),
	});
}
