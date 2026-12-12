// Verify desktop packaging does not bundle third-party research skill packs and keeps
// the harness package + beforePack release gate intact.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { parse } = require("yaml");

function checkBioEvalExcluded(harness, builder) {
	const [pack] = JSON.parse(
		execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
			cwd: harness,
			encoding: "utf8",
			shell: process.platform === "win32",
		}),
	);
	const files = pack.files.map((file) => file.path);
	// Desktop and core updates copy these directories directly, bypassing npm's file list.
	for (const dir of ["src", "agents", "skills"]) {
		files.push(...fs.readdirSync(path.join(harness, dir), { recursive: true }));
	}
	assert.deepEqual(
		files.filter((name) => name.includes("bio-eval")),
		[],
		"bio-eval must stay dev-only",
	);
	assert.doesNotMatch(fs.readFileSync(path.join(harness, "package.json"), "utf8"), /bio-eval/);
	assert.doesNotMatch(JSON.stringify(builder.extraResources), /bio-eval/);
}

function main() {
	const root = path.resolve(__dirname, "..");
	const desktop = path.join(root, "packages/desktop");
	const builder = parse(fs.readFileSync(path.join(desktop, "electron-builder.yml"), "utf8"));
	const researchEntries = (builder.extraResources ?? []).filter(
		(entry) =>
			typeof entry.from === "string" &&
			(entry.from.includes("research-skills") || String(entry.to ?? "").includes("research-skills")),
	);
	assert.deepEqual(
		researchEntries,
		[],
		"electron-builder.yml must not bundle third-party research-skills packs",
	);
	assert.equal(builder.beforePack, "../../scripts/verify-desktop-release.cjs");
	const harnessEntry = (builder.extraResources ?? []).find(
		(entry) => entry.to === "harness-package/node_modules/@gyoungwe/drone-harness",
	);
	assert.ok(harnessEntry, "electron-builder.yml must bundle @gyoungwe/drone-harness");
	const contracts = builder.extraResources.find(
		(entry) => entry.to === "harness-package/node_modules/@gyoungwe/drone-contracts",
	);
	assert.ok(
		contracts?.filter.includes("src/**/*") && contracts.filter.includes("package.json"),
		"ship the contracts package beside harness",
	);
	const manifest = JSON.parse(fs.readFileSync(path.resolve(desktop, contracts.from, "package.json"), "utf8"));
	const harness = JSON.parse(
		fs.readFileSync(path.resolve(desktop, harnessEntry.from, "package.json"), "utf8"),
	);
	assert.equal(harness.dependencies[manifest.name], manifest.version);
	checkBioEvalExcluded(path.resolve(desktop, harnessEntry.from), builder);
	assert.ok(harnessEntry.filter.includes("src/**/*"));
	assert.ok(
		!builder.extraResources.some((entry) => entry.to?.startsWith("harness-package/node_modules/@drone/")),
	);

	const desktopPkg = JSON.parse(fs.readFileSync(path.join(desktop, "package.json"), "utf8"));
	const distScript = String(desktopPkg.scripts?.dist ?? "");
	assert.ok(
		!distScript.includes("sync-research-skills.py"),
		"desktop dist must not call sync-research-skills.py",
	);
	assert.ok(distScript.includes("stage-pi-packages.mjs"), "desktop dist must keep stage-pi-packages.mjs");
	assert.ok(
		distScript.includes("stage-extension-packages.mjs"),
		"desktop dist must keep stage-extension-packages.mjs",
	);

	const releaseWorkflow = fs.readFileSync(path.join(root, ".github/workflows/release.yml"), "utf8");
	assert.ok(
		!releaseWorkflow.includes("sync-research-skills.py"),
		"release.yml must not invoke sync-research-skills.py",
	);
	assert.equal(
		fs.existsSync(path.join(root, ".github/workflows/update-research-skills.yml")),
		false,
		"weekly update-research-skills.yml workflow must be removed",
	);

	console.log(
		"research-skills packaging check passed: no third-party research-skills bundled; harness & release gate intact",
	);
}

try {
	main();
} catch (error) {
	console.error(error);
	process.exitCode = 1;
}
