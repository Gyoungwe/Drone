import type { KnipConfig } from "knip";

const config: KnipConfig = {
	workspaces: {
		".": {
			entry: ["scripts/**/*.{mjs,mts,js,ts}"],
			project: ["scripts/**/*.{mjs,mts,js,ts}"],
		},
		"packages/desktop": {
			// electron-vite default entries; Knip has no electron-vite plugin.
			entry: [
				"src/main/index.ts",
				"src/preload/index.ts",
				"src/renderer/src/main.tsx",
				"src/renderer/src/vendor/stream-monaco-stub.ts",
				"scripts/**/*.{mjs,ts,tsx}",
			],
			project: ["src/**/*.{ts,tsx}", "scripts/**/*.{mjs,ts,tsx}"],
			// pi-ai is kept external via electron-vite externalizeDepsPlugin; tailwindcss is imported from globals.css.
			ignoreDependencies: ["@earendil-works/pi-ai", "tailwindcss"],
		},
		"packages/backend": {
			entry: ["src/decisions/calibrate-cli.ts"],
			project: ["src/**/*.{ts,tsx,mts,mjs}", "test/**/*.{ts,tsx,mts,mjs}"],
		},
		"packages/*": {
			project: ["src/**/*.{ts,tsx,mts,mjs}", "test/**/*.{ts,tsx,mts,mjs}"],
		},
	},
	// Agent-invoked CLIs/libraries with no static import in the repo.
	ignoreDependencies: ["@ast-grep/cli", "ts-morph"],
	ignore: ["**/out/**", "**/dist/**"],
};

export default config;
