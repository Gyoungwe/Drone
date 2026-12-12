import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type UserConfig } from "electron-vite";
import type { Plugin } from "vite";
import { withTencilDev } from "./scripts/tencil-dev";

const BOOTSTRAP_ENTRY = resolve(__dirname, "src/main/bootstrap.ts");
const MAIN_SRC_DIR = resolve(__dirname, "src/main");
const SHELL_QUERY = "?shell-bundle";

/**
 * Keeps the immutable thin-shell entry (`out/main/index.js`) and hot-swappable core entry
 * (`out/main/core.js`) in disjoint module graphs so Rolldown emits zero shared `./chunks/*`
 * files between them — otherwise a hot-updated `core.js` staged under `<userData>` would fail
 * to resolve `./chunks/*` at runtime.
 */
function isolateThinShellBundlePlugin(): Plugin {
	return {
		name: "drone-isolate-thin-shell-bundle",
		enforce: "pre",
		async resolveId(source, importer, options) {
			if (!importer || !source.startsWith(".")) return null;
			const cleanImporter = importer.endsWith(SHELL_QUERY)
				? importer.slice(0, -SHELL_QUERY.length)
				: importer;
			if (cleanImporter !== BOOTSTRAP_ENTRY && !importer.endsWith(SHELL_QUERY)) return null;
			const resolved = await this.resolve(source, cleanImporter, { ...options, skipSelf: true });
			if (!resolved || resolved.external) return resolved;
			if (resolved.id.startsWith(MAIN_SRC_DIR) && !resolved.id.endsWith(SHELL_QUERY)) {
				return `${resolved.id}${SHELL_QUERY}`;
			}
			return resolved;
		},
		load(id) {
			if (!id.endsWith(SHELL_QUERY)) return null;
			return readFileSync(id.slice(0, -SHELL_QUERY.length), "utf8");
		},
	};
}

const config: UserConfig = {
	main: {
		plugins: [isolateThinShellBundlePlugin()],
		build: {
			minify: true,
			externalizeDeps: {
				exclude: [
					"@drone/backend",
					"@drone/shared",
					"@gyoungwe/drone-harness",
					"ws",
					"@block65/webcrypto-web-push",
				],
			},
			rolldownOptions: {
				input: {
					index: BOOTSTRAP_ENTRY,
					core: resolve(__dirname, "src/main/core.ts"),
				},
				// ssh2 has an optional cpu-features native module. Keep the package
				// external so electron-builder can rebuild it for Electron's ABI;
				// bundling a Node-built .node file makes packaged startup fail.
				external: ["@earendil-works/pi-coding-agent", "ssh2"],
			},
		},
		resolve: {
			alias: {
				"@drone/backend": resolve(__dirname, "../backend/src/index.ts"),
				"@drone/shared/causality": resolve(__dirname, "../shared/src/causality.ts"),
				"@drone/shared/harness-contracts/node": resolve(__dirname, "../shared/src/harness-contracts/node.ts"),
				"@drone/shared/harness-contracts": resolve(__dirname, "../shared/src/harness-contracts/index.ts"),
				"@drone/shared/stable-json": resolve(__dirname, "../shared/src/stable-json.ts"),
				"@drone/shared": resolve(__dirname, "../shared/src/index.ts"),
				"@gyoungwe/drone-harness/research-skills": resolve(
					__dirname,
					"../harness/src/research-skills/index.ts",
				),
			},
		},
	},
	preload: {
		build: {
			minify: true,
			externalizeDeps: { exclude: ["@drone/shared"] },
			rolldownOptions: {
				input: {
					index: resolve(__dirname, "src/preload/index.ts"),
					"pdf-render": resolve(__dirname, "src/preload/pdf-render.ts"),
				},
				output: {
					format: "cjs",
					entryFileNames: "[name].cjs",
				},
			},
		},
		resolve: {
			alias: {
				"@drone/shared": resolve(__dirname, "../shared/src/index.ts"),
			},
		},
	},
	renderer: {
		build: {
			minify: true,
			rolldownOptions: {
				input: {
					index: resolve(__dirname, "src/renderer/index.html"),
					"pdf-render": resolve(__dirname, "src/renderer/pdf-render.html"),
				},
			},
		},
		resolve: {
			alias: {
				"@drone/shared": resolve(__dirname, "../shared/src/index.ts"),
				"@renderer": resolve(__dirname, "src/renderer/src"),
			},
		},
		// DRONE_VERSION：启动动画按版本决定完整 / 极速播放（版本更新后完整播一次）。
		define: {
			"import.meta.env.DRONE_VERSION": JSON.stringify(
				JSON.parse(readFileSync(resolve(__dirname, "package.json"), "utf8")).version,
			),
		},
		plugins: [react(), tailwindcss()],
	},
};

// DRONE_TENCIL=1 的开发态（npm run dev:tencil）才给 renderer 加 Tencil；构建与默认 dev 原样返回 config。
export default defineConfig(({ command }) => withTencilDev(config, command));
