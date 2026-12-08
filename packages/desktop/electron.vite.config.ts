import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type UserConfig } from "electron-vite";
import { withTencilDev } from "./scripts/tencil-dev";

const config: UserConfig = {
	main: {
		build: {
			minify: true,
			externalizeDeps: { exclude: ["@drone/backend", "@drone/shared", "@gyoungwe/drone-harness"] },
			rolldownOptions: {
				input: {
					index: resolve(__dirname, "src/main/bootstrap.ts"),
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
