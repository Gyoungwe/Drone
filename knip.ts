import type { KnipConfig } from "knip";

const config: KnipConfig = {
	workspaces: {
		".": {
			entry: [
				"scripts/academic-eval/bio-eval/index.ts",
				"scripts/academic-eval/score.mjs",
				"scripts/check-bloat.mjs",
				"scripts/check-staged.mjs",
				"scripts/lib/check-release-asar.mjs",
				"scripts/build-nsh-hot-update.mjs",
				"scripts/sync-nsh-protocol.mjs",
			],
			project: ["scripts/**/*.{mjs,mts,js,ts}"],
		},
		"packages/desktop": {
			// electron-vite default entries; Knip has no electron-vite plugin.
			entry: [
				"src/main/bootstrap.ts",
				"src/main/core.ts",
				"src/preload/index.ts",
				"src/renderer/src/main.tsx",
				"scripts/**/*.{mjs,ts,tsx}",
			],
			project: ["src/**/*.{ts,tsx,css}", "scripts/**/*.{mjs,ts,tsx}"],
			// pi-ai is kept external via electron-vite externalizeDepsPlugin.
			ignoreDependencies: ["@earendil-works/pi-ai"],
		},
		"packages/*": {
			project: ["src/**/*.{ts,tsx,mts,mjs}", "test/**/*.{ts,tsx,mts,mjs}"],
		},
	},
	// Agent-invoked CLIs/libraries with no static import in the repo.
	ignoreDependencies: ["@ast-grep/cli", "ts-morph"],
};

export default config;
