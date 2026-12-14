import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	type BundledExtensionPackage,
	bundledExtensionPaths,
	isBundledPath,
	isProviderEntry,
	readBundledExtensions,
} from "./bundled";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function modules(packages: Record<string, string>): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "drone-bundled-")));
	roots.push(root);
	for (const [name, version] of Object.entries(packages)) {
		const at = join(root, name);
		mkdirSync(at, { recursive: true });
		writeFileSync(
			join(at, "package.json"),
			JSON.stringify({ name, version, pi: { extensions: ["./index.ts"] } }),
		);
	}
	return root;
}

it("takes each bundled package from the first root holding it: staged extensions, then the workspace harness", () => {
	const staged = modules({ "@gyoungwe/pi-core": "1.0.0", "@gyoungwe/pi-research": "2.0.0" });
	const workspace = modules({ "@gyoungwe/drone-harness": "0.1.0", "@gyoungwe/pi-core": "0.0.1" });
	const found = readBundledExtensions([staged, workspace]);
	expect(found.map((pkg) => [pkg.name, pkg.version])).toEqual([
		["@gyoungwe/drone-harness", "0.1.0"],
		["@gyoungwe/pi-core", "1.0.0"],
		["@gyoungwe/pi-research", "2.0.0"],
	]);
	// Harness must come first in main sessions so its before_agent_start narrows skills before other extensions
	// read event.systemPrompt.
	expect(bundledExtensionPaths(found, "main")[0]).toBe(
		join(workspace, "@gyoungwe/drone-harness", "index.ts"),
	);
	// The harness has no read-only entry, so bot children never load the router.
	expect(bundledExtensionPaths(found, "bot")).toEqual([]);
	// Execution-capable child bots load full domain entries, but never drone-harness or non-readonly pi-core.
	expect(bundledExtensionPaths(found, "bot-exec")).toEqual([
		join(staged, "@gyoungwe/pi-research", "index.ts"),
	]);
});

it("isBundledPath normalizes Windows separators, drive case, trailing slashes and rejects prefix/traversal escapes", () => {
	const makePkg = (root: string): BundledExtensionPackage => ({
		name: "@gyoungwe/pi-core",
		key: "pi-core",
		version: "1.0.0",
		root,
		entries: [],
		skills: [],
	});
	const posixPkgs = [makePkg("/app/ext/pi-core/")];
	expect(isBundledPath(posixPkgs, "/app/ext/pi-core")).toBe(true);
	expect(isBundledPath(posixPkgs, "/app/ext/pi-core/dist/index.mjs")).toBe(true);
	expect(isBundledPath(posixPkgs, "/app/ext/pi-core-evil/index.mjs")).toBe(false);
	expect(isBundledPath(posixPkgs, "/app/ext/pi-core/../evil/index.mjs")).toBe(false);

	const winPkgs = [makePkg("D:\\a\\Drone\\extension-packages\\@gyoungwe\\pi-core\\")];
	expect(
		isBundledPath(winPkgs, "D:\\a\\Drone\\extension-packages\\@gyoungwe\\pi-core\\dist\\index.mjs"),
	).toBe(true);
	expect(
		isBundledPath(winPkgs, "d:\\a\\Drone\\extension-packages\\@gyoungwe\\pi-core\\dist\\index.mjs"),
	).toBe(true);
	expect(isBundledPath(winPkgs, "D:\\a\\Drone\\extension-packages\\@gyoungwe\\pi-core-evil\\index.mjs")).toBe(
		false,
	);
	expect(
		isBundledPath(winPkgs, "D:\\a\\Drone\\extension-packages\\@gyoungwe\\pi-core\\..\\evil\\index.mjs"),
	).toBe(false);
});

it("keeps provider registration out of both main and child session loaders", () => {
	const pkg: BundledExtensionPackage = {
		name: "@gyoungwe/pi-lab-tools",
		key: "pi-lab-tools",
		version: "1",
		root: "/lab",
		skills: [],
		entries: ["tools.mjs", "agy.provider.mjs", "tools.readonly.mjs"],
	};
	expect(pkg.entries.filter(isProviderEntry)).toEqual(["agy.provider.mjs"]);
	for (const kind of ["main", "bot-exec"] as const)
		expect(bundledExtensionPaths([pkg], kind)).toEqual(["tools.mjs", "tools.readonly.mjs"]);
	expect(bundledExtensionPaths([pkg], "bot")).toEqual(["tools.readonly.mjs"]);
});

it("loads pi-fastbrain full entry in main sessions while confining bot and bot-exec to status.readonly.mjs", () => {
	const staged = realpathSync(mkdtempSync(join(tmpdir(), "drone-bundled-fb-")));
	roots.push(staged);
	const harnessDir = join(staged, "@gyoungwe/drone-harness");
	mkdirSync(join(harnessDir, "dist"), { recursive: true });
	writeFileSync(
		join(harnessDir, "package.json"),
		JSON.stringify({
			name: "@gyoungwe/drone-harness",
			version: "0.1.0",
			pi: { extensions: ["./dist/index.mjs"] },
		}),
	);
	const fbDir = join(staged, "@gyoungwe/pi-fastbrain");
	mkdirSync(join(fbDir, "dist"), { recursive: true });
	writeFileSync(
		join(fbDir, "package.json"),
		JSON.stringify({
			name: "@gyoungwe/pi-fastbrain",
			version: "0.2.0",
			pi: { extensions: ["./dist/index.mjs", "./dist/status.readonly.mjs"] },
		}),
	);

	const found = readBundledExtensions([staged]);
	expect(found.map((pkg) => pkg.name)).toEqual(["@gyoungwe/drone-harness", "@gyoungwe/pi-fastbrain"]);

	const mainEntries = bundledExtensionPaths(found, "main");
	expect(mainEntries[0]).toBe(join(harnessDir, "dist", "index.mjs"));
	expect(mainEntries).toContain(join(fbDir, "dist", "index.mjs"));
	expect(mainEntries).toContain(join(fbDir, "dist", "status.readonly.mjs"));

	expect(bundledExtensionPaths(found, "bot")).toEqual([join(fbDir, "dist", "status.readonly.mjs")]);
	expect(bundledExtensionPaths(found, "bot-exec")).toEqual([join(fbDir, "dist", "status.readonly.mjs")]);
});
