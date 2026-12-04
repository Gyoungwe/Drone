// Verify bundled pi packages and Pi 1.7 native MCP runtime wiring.
//
//   node scripts/check-pi-packages.mjs                    config mapping + staged tree + native MCP load smoke
//   node scripts/check-pi-packages.mjs --packaged <dist>  the same against every packaged app in <dist>
//                                                         (e.g. dist/linux-unpacked/resources, *.app/Contents/Resources)
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { PI_PACKAGES_DIR, verifyStaged } from "./stage-pi-packages.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function builderMapping() {
	const config = parse(readFileSync(join(root, "packages/desktop/electron-builder.yml"), "utf8"));
	const entry = config.extraResources.find((item) => item.from === "pi-packages/node_modules");
	assert(entry, "electron-builder.yml must copy pi-packages/node_modules into extraResources");
	assert.equal(
		entry.to,
		"pi-packages/node_modules",
		"desktop main loads <resources>/pi-packages/node_modules",
	);
	assert(entry.filter?.includes("**/*"), "pi-packages extraResources filter must include **/*");
	const manifest = JSON.parse(readFileSync(join(PI_PACKAGES_DIR, "package.json"), "utf8"));
	assert.equal(
		manifest.dependencies?.["pi-mcp-adapter"],
		undefined,
		"pi-packages/package.json must not pin retired pi-mcp-adapter",
	);
	const shared = readFileSync(join(root, "packages/shared/src/mcp.ts"), "utf8");
	assert(
		shared.includes('MCP_RUNTIME_KIND = "pi-native"'),
		'packages/shared/src/mcp.ts must declare MCP_RUNTIME_KIND = "pi-native"',
	);
}

async function loadSmoke() {
	const { createMcpExtension, DefaultResourceLoader, SettingsManager } = await import(
		"@earendil-works/pi-coding-agent"
	);
	const temp = mkdtempSync(join(tmpdir(), "drone-pi-packages-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(temp, "agent");
	try {
		const loader = new DefaultResourceLoader({
			cwd: temp,
			agentDir: join(temp, "agent"),
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noSkills: true,
			extensionFactories: [createMcpExtension()],
		});
		await loader.reload();
		const { extensions, errors } = loader.getExtensions();
		assert.deepEqual(errors, [], "Pi 1.7 native MCP extension failed to load");
		const runtime = extensions.find((extension) => extension.commands.has("mcp"));
		assert(runtime, "Pi 1.7 native MCP extension did not register /mcp");
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(temp, { recursive: true, force: true });
	}
}

function packagedResources(dir, depth = 0, found = []) {
	if (depth > 5 || !existsSync(dir)) return found;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
		const path = join(dir, entry.name);
		if (/^resources$/i.test(entry.name) && existsSync(join(path, "app.asar"))) found.push(path);
		else if (!entry.name.endsWith(".asar.unpacked") && entry.name !== "node_modules")
			packagedResources(path, depth + 1, found);
	}
	return found;
}

const packagedArg = process.argv.indexOf("--packaged");
builderMapping();
if (packagedArg >= 0) {
	const dist = resolve(process.argv[packagedArg + 1] ?? "");
	const targets = packagedResources(dist);
	assert(targets.length > 0, `no packaged app resources found under ${dist}`);
	for (const resources of targets) {
		const nodeModules = join(resources, "pi-packages", "node_modules");
		const versions = verifyStaged(nodeModules);
		await loadSmoke();
		console.log(`[check-pi-packages] ${resources}: ${JSON.stringify(versions)}`);
	}
} else {
	const nodeModules = join(PI_PACKAGES_DIR, "node_modules");
	const versions = verifyStaged(nodeModules);
	await loadSmoke();
	console.log(`[check-pi-packages] staged ${JSON.stringify(versions)}`);
}
