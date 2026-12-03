// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { deriveHostPluginPackages } from "./host-plugin-packages";
import { scanInstalledPackages } from "./installed-package-scan";

const temp: { root?: string } = {};

beforeEach(async () => {
	temp.root = await mkdtemp(join(tmpdir(), "drone-host-packages-"));
});
afterEach(async () => {
	if (temp.root) await rm(temp.root, { recursive: true, force: true });
});

/** Write a package into `<modules>/<name>`. */
async function writePackage(
	modules: string,
	name: string,
	options: { version?: string; manifest?: unknown; packageJson?: Record<string, unknown> } = {},
) {
	const dir = join(modules, ...name.split("/"));
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, "package.json"),
		JSON.stringify({ name, version: options.version ?? "1.0.0", ...options.packageJson }),
	);
	if (options.manifest !== undefined) {
		await writeFile(join(dir, "plugin.manifest.json"), JSON.stringify(options.manifest));
	}
	return dir;
}

it("lists only the installed first-party packages, sorted, with the host each one declares", async () => {
	const root = temp.root ?? "";
	const modules = join(root, "node_modules");
	await writePackage(modules, "@gyoungwe/zeta-plugin", { version: "1.2.3" });
	await writePackage(modules, "@gyoungwe/ui-plugin", {
		manifest: { entrypoints: { ui: "./ui/plugin.json" } },
	});
	await writePackage(modules, "@gyoungwe/runtime-plugin", {
		manifest: { entrypoints: { desktopRuntime: "./dist/runtime.mjs" } },
	});
	await writePackage(modules, "@gyoungwe/plugin-api", { version: "2.1.0" });
	await writePackage(modules, "react", { version: "19.0.0" });
	await writePackage(modules, "@other/plugin", { version: "1.0.0" });

	const packages = deriveHostPluginPackages(scanInstalledPackages([modules]));

	expect(packages.map(({ name, host, status }) => ({ name, host, status }))).toEqual([
		{ name: "@gyoungwe/runtime-plugin", host: "desktop", status: "available" },
		{ name: "@gyoungwe/ui-plugin", host: "desktop", status: "available" },
		{ name: "@gyoungwe/zeta-plugin", host: "pi", status: "available" },
	]);
	expect(packages.find(({ name }) => name === "@gyoungwe/zeta-plugin")?.version).toBe("1.2.3");
});

it("lists nothing when no first-party package is installed", () => {
	expect(deriveHostPluginPackages(scanInstalledPackages([join(temp.root ?? "", "missing")]))).toEqual([]);
});

it("takes the installed version and the package's own manifest", async () => {
	const root = temp.root ?? "";
	const modules = join(root, "node_modules");
	await writePackage(modules, "@gyoungwe/sample-plugin", {
		version: "9.9.9",
		manifest: {
			schemaVersion: 1,
			entrypoints: { extension: "./dist/index.mjs" },
			capabilities: ["research"],
			hosts: ["native-pi"],
			permissions: { filesystem: ["workspace-read"], network: [] },
		},
	});

	const [research] = deriveHostPluginPackages(scanInstalledPackages([modules]));

	expect(research?.name).toBe("@gyoungwe/sample-plugin");
	expect(research?.host).toBe("pi");
	expect(research?.version).toBe("9.9.9");
	expect(research?.source).toBe("drone");
	expect(research?.manifestDeclared).toBe(true);
	expect(research?.capabilities).toEqual(["research"]);
	expect(research?.hosts).toEqual(["native-pi"]);
	expect(research?.permissions).toEqual({ filesystem: ["workspace-read"], network: [] });
});

it("reports a package with no declaration of its own as unknown rather than drone", async () => {
	const root = temp.root ?? "";
	const modules = join(root, "node_modules");
	const name = "@gyoungwe/undeclared-plugin";
	await writePackage(modules, name, { version: "2.0.0", packageJson: { description: "No manifest" } });

	const plugin = deriveHostPluginPackages(scanInstalledPackages([modules])).find(
		(entry) => entry.name === name,
	);

	expect(plugin).toMatchObject({ status: "available", source: "unknown", description: "No manifest" });
	expect(plugin?.manifestDeclared).toBeUndefined();
});
