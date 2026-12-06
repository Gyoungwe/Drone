import type { KnipConfig } from "knip";

const config: KnipConfig = {
	workspaces: {
		".": {
			entry: [
				"scripts/academic-eval/score.mjs",
				"scripts/academic-eval/score.test.mjs",
				"scripts/b3-pipeline/rnaseq-smoke.test.mjs",
				"scripts/check-architecture.mjs",
				"scripts/check-architecture.test.mjs",
				"scripts/check-bloat.mjs",
				"scripts/check-bloat.test.mjs",
				"scripts/check-host-domain-dependencies.mjs",
				"scripts/check-host-domain-dependencies.test.mjs",
				"scripts/check-host-independence.mjs",
				"scripts/check-host-independence.test.mjs",
				"scripts/check-lint-baseline.mjs",
				"scripts/check-lint-baseline.test.mjs",
				"scripts/check-local-desktop-artifact.mjs",
				"scripts/check-market-plugin-lifecycle.mjs",
				"scripts/check-modern-web-guidance-hook.test.mjs",
				"scripts/check-native-plugin-boundary.mjs",
				"scripts/check-native-plugin-boundary.test.mjs",
				"scripts/check-pi-packages.mjs",
				"scripts/check-protocols-readonly.mjs",
				"scripts/check-release-artifacts.mjs",
				"scripts/check-release-signing.mjs",
				"scripts/check-release-signing.test.mjs",
				"scripts/check-research-browser-acceptance.mjs",
				"scripts/check-skills.mjs",
				"scripts/check-skills.test.mjs",
				"scripts/check-staged.mjs",
				"scripts/check-staged.test.mjs",
				"scripts/check-structure.mjs",
				"scripts/check-structure.test.mjs",
				"scripts/check-upgrade-release.mjs",
				"scripts/check-zero-domain.mjs",
				"scripts/check-zero-domain.test.mjs",
				"scripts/eval-mainline.mjs",
				"scripts/eval-mainline.test.mjs",
				"scripts/is-main-module.test.mjs",
				"scripts/replay-trace.mts",
				"scripts/run-bio-eval.mjs",
				"scripts/stage-extension-packages.mjs",
				"scripts/stage-extension-packages.test.mjs",
				"scripts/stage-pi-packages.mjs",
				"scripts/stage-plugin-runtime.mjs",
				"scripts/stage-preset.mjs",
				"scripts/stage-preset.test.mjs",
			],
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
