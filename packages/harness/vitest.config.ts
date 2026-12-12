import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["test/**/*.test.ts", "src/**/*.test.ts", "../../scripts/academic-eval/**/*.test.ts"],
		testTimeout: 15_000,
		pool: "forks",
		// Temporary HOME and PI_CODING_AGENT_DIR per test process: never the real ~/.pi (T762).
		setupFiles: ["./test/setup-home.ts"],
	},
});
