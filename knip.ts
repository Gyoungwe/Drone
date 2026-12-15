import type { KnipConfig } from "knip";

const config: KnipConfig = {
	workspaces: {
		".": {
			entry: [
				"scripts/academic-eval/bio-eval/index.ts",
				"scripts/academic-eval/score.mjs",
				"scripts/check-bloat.mjs",
				"scripts/check-staged.mjs",
				"scripts/build-nsh-hot-update.mjs",
				"scripts/sync-nsh-protocol.mjs",
			],
			project: ["scripts/**/*.{mjs,mts,js,ts}"],
		},
		"packages/*": {
			project: ["src/**/*.{ts,tsx,mts,mjs}", "test/**/*.{ts,tsx,mts,mjs}"],
		},
	},
	// Agent-invoked CLIs/libraries with no static import in the repo.
	ignoreDependencies: ["@ast-grep/cli", "ts-morph"],
};

export default config;
