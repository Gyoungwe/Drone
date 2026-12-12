import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bundledWinsOptions } from "../src/session-engine/package-allowlist";
import { DefaultResourceLoader, SettingsManager } from "../src/session-engine/sdk";

// T770: settings.json's top-level `extensions` naming a copy of a host package (by folder or by file) must not
// run it; the App's own bundled roots and third-party paths keep loading.

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function world() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "drone-settings-extensions-")));
	roots.push(root);
	const agentDir = join(root, "agent");
	const project = join(root, "project");
	mkdirSync(join(project, ".pi"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	const pkg = (dir: string, name: string, body = `throw new Error('host copy ran: ${name}');\n`) => {
		const at = join(root, dir);
		mkdirSync(join(at, "src"), { recursive: true });
		writeFileSync(join(at, "package.json"), JSON.stringify({ name, pi: { extensions: ["./src/index.ts"] } }));
		writeFileSync(join(at, "src", "index.ts"), body);
		return at;
	};
	return { root, agentDir, project, pkg };
}

async function load(
	w: ReturnType<typeof world>,
	user: string[],
	project: string[],
	bundledRoots: string[] = [],
) {
	writeFileSync(join(w.agentDir, "settings.json"), JSON.stringify({ extensions: user }));
	writeFileSync(join(w.project, ".pi", "settings.json"), JSON.stringify({ extensions: project }));
	const settingsManager = SettingsManager.create(w.project, w.agentDir, { projectTrusted: true });
	const scope = { cwd: w.project, agentDir: w.agentDir, settingsManager };
	const loader = new DefaultResourceLoader({
		...scope,
		...bundledWinsOptions(scope, { skillDirs: [], roots: bundledRoots }, {}),
	});
	await loader.reload();
	const paths = loader
		.getExtensions()
		.extensions.map((extension) => extension.path)
		.filter((path) => !path.startsWith("<inline:"));
	return { errors: loader.getExtensions().errors, paths };
}

describe("optional user classifier", () => {
	const name = "@gyoungwe/pi-fastbrain";
	it.each(["user", "project", "manual", "redirected", "bundled", "other", "misnamed"])("%s", async (mode) => {
		const fixture = world();
		const pkg = mode === "other" ? "@gyoungwe/pi-core" : name;
		const base = mode === "project" ? "project/.pi" : "agent";
		const folder = join(base, "npm/node_modules", pkg);
		const root = join(fixture.root, folder);
		if (mode === "redirected") {
			mkdirSync(join(root, ".."), { recursive: true });
			symlinkSync(fixture.pkg("outside", name), root);
		} else fixture.pkg(folder, mode === "misnamed" ? "@gyoungwe/pi-core" : pkg);
		const settings = mode === "manual" ? { extensions: [root] } : { packages: ["npm:" + pkg] };
		writeFileSync(join(fixture.root, base, "settings.json"), JSON.stringify(settings));
		const settingsManager = SettingsManager.create(fixture.project, fixture.agentDir, {
			projectTrusted: true,
		});
		const options = bundledWinsOptions(
			{ cwd: fixture.project, agentDir: fixture.agentDir, settingsManager },
			{ skillDirs: [], roots: mode === "bundled" ? [fixture.pkg("builtin", name)] : [] },
			{},
		);
		const factory = await options.extensionFactoryForPath(join(root, "src/index.ts"));
		expect(typeof factory).toBe(mode === "user" ? "undefined" : "function");
	});
});

describe("settings.json top-level extensions cannot bring back a host package copy", () => {
	it("skips a copy named by folder (user settings) and by entry file (project settings, relative path)", async () => {
		const w = world();
		const byFolder = w.pkg("copies/pi-core", "@gyoungwe/pi-core");
		w.pkg("copies/harness", "@GyoungWe/drone-harness");
		const result = await load(w, [byFolder], ["../../copies/harness/src/index.ts"]);
		expect(result.errors).toEqual([]);
		expect(result.paths).toEqual([]);
	});

	it("keeps third-party paths and the App's own bundled root", async () => {
		const w = world();
		const third = w.pkg("tools/pi-foo", "pi-foo", "export default function () {}\n");
		const bundled = w.pkg("app/drone-harness", "@gyoungwe/drone-harness", "export default function () {}\n");
		const loose = join(w.root, "loose.ts");
		writeFileSync(loose, "export default function () {}\n");
		const result = await load(w, [third, loose], [bundled], [bundled]);
		expect(result.errors).toEqual([]);
		expect(result.paths.sort()).toEqual(
			[join(third, "src", "index.ts"), loose, join(bundled, "src", "index.ts")].sort(),
		);
	});
});
