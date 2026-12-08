import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-core-update-hooks-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("registerShellDependencyHooks", () => {
	it("prefers slot-local node_modules and falls back to shell app node_modules", () => {
		const root = makeTempDir();
		const shellDir = join(root, "shell");
		const slotDir = join(root, "slot");

		// Shell has both pkg-shared (v1) and pkg-shell-only
		mkdirSync(join(shellDir, "node_modules", "pkg-shared"), { recursive: true });
		writeFileSync(
			join(shellDir, "node_modules", "pkg-shared", "package.json"),
			JSON.stringify({ name: "pkg-shared", type: "module", main: "index.js" }),
		);
		writeFileSync(join(shellDir, "node_modules", "pkg-shared", "index.js"), 'export const from = "shell";\n');

		mkdirSync(join(shellDir, "node_modules", "pkg-shell-only"), { recursive: true });
		writeFileSync(
			join(shellDir, "node_modules", "pkg-shell-only", "package.json"),
			JSON.stringify({ name: "pkg-shell-only", type: "module", main: "index.js" }),
		);
		writeFileSync(
			join(shellDir, "node_modules", "pkg-shell-only", "index.js"),
			'export const tag = "from-shell-asar";\n',
		);
		const shellEntry = join(shellDir, "index.js");
		writeFileSync(shellEntry, "export {};\n");

		// Slot overrides pkg-shared (v2) and imports pkg-shell-only from shell fallback
		mkdirSync(join(slotDir, "node_modules", "pkg-shared"), { recursive: true });
		writeFileSync(
			join(slotDir, "node_modules", "pkg-shared", "package.json"),
			JSON.stringify({ name: "pkg-shared", type: "module", main: "index.js" }),
		);
		writeFileSync(join(slotDir, "node_modules", "pkg-shared", "index.js"), 'export const from = "slot";\n');

		mkdirSync(join(slotDir, "main"), { recursive: true });
		const slotCore = join(slotDir, "main", "core.mjs");
		writeFileSync(
			slotCore,
			[
				'import { from } from "pkg-shared";',
				'import { tag } from "pkg-shell-only";',
				"export const resolved = { from, tag };",
			].join("\n"),
		);

		const hooksModuleUrl = pathToFileURL(resolve(import.meta.dirname, "module-hooks.ts")).href;
		const script = [
			`import { registerShellDependencyHooks } from ${JSON.stringify(hooksModuleUrl)};`,
			`const deregister = registerShellDependencyHooks({ slotDir: ${JSON.stringify(slotDir)}, shellEntryUrl: ${JSON.stringify(pathToFileURL(shellEntry).href)} });`,
			`const loaded = await import(${JSON.stringify(pathToFileURL(slotCore).href)});`,
			"deregister();",
			"console.log(JSON.stringify(loaded.resolved));",
		].join("\n");

		const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
			encoding: "utf8",
		}).trim();
		expect(JSON.parse(stdout)).toEqual({ from: "slot", tag: "from-shell-asar" });
	});
});
