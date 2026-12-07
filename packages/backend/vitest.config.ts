import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url));
const TEST_FILE = /\.(?:test|spec)\.[^/]+$/;
const REAL_RUNTIME =
	/\bnew\s+SessionService\s*\(|\bcreateAgentSession\s*\(|\bnew\s+AgentSession\s*\(|\bstartBuiltinCore\s*\(/;

/**
 * Keep tests that instantiate SessionService/createAgentSession in the SDK project
 * even when their filenames predate the `*-sdk.test.*` convention. This keeps
 * the unit project hermetic while automatically classifying newly added tests.
 */
function runtimeTestFiles(dir: string): string[] {
	const result: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === "dist") continue;
		const path = resolve(dir, entry.name);
		if (entry.isDirectory()) {
			result.push(...runtimeTestFiles(path));
			continue;
		}
		if (!TEST_FILE.test(entry.name)) continue;
		if (REAL_RUNTIME.test(readFileSync(path, "utf8"))) {
			result.push(relative(PACKAGE_ROOT, path).split(sep).join("/"));
		}
	}
	return result.sort();
}

const runtimeTests = runtimeTestFiles(PACKAGE_ROOT);
const SDK_TEST_GLOB = "**/*-sdk.test.*";
const ALL_TEST_GLOB = "**/*.{test,spec}.{ts,tsx,js,jsx,mts,mjs}";

export default defineConfig({
	test: {
		// SQLite services create native workers. Isolate test files in processes and
		// bound concurrency to keep native worker startup and channel-watch fixtures
		// predictable on both developer machines and CI.
		pool: "forks",
		// Cap to 2 workers on Windows and CI (3-vCPU macOS runners oversubscribe during simultaneous
		// jiti extension cold-starts + SQLite worker init under 4 workers).
		maxWorkers: process.platform === "win32" || process.env.CI ? 2 : 4,
		// Windows runners do file and SQLite I/O several times slower; the 5 s default
		// timed out file-heavy tests (discovery service, experience store) at random.
		testTimeout: process.platform === "win32" ? 30_000 : 5_000,
		// Temporary HOME and PI_CODING_AGENT_DIR per test process, in both projects: never the real ~/.pi (T762).
		setupFiles: [fileURLToPath(new URL("../harness/test/setup-home.ts", import.meta.url))],
		hookTimeout: process.platform === "win32" ? 30_000 : 10_000,
		minWorkers: 1,
		projects: [
			{
				extends: true,
				test: {
					name: "unit",
					include: [ALL_TEST_GLOB],
					exclude: [SDK_TEST_GLOB, ...runtimeTests, "**/node_modules/**"],
				},
			},
			{
				extends: true,
				test: {
					name: "sdk",
					include: [SDK_TEST_GLOB, ...runtimeTests],
					testTimeout: process.platform === "win32" ? 30_000 : 15_000,
				},
			},
		],
	},
});
