// Verify desktop packaging does not bundle third-party research skill packs and keeps
// the harness package + beforePack release gate intact.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { parse } = require("yaml");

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
	const shared = builder.extraResources.find(
		(entry) => entry.to === "harness-package/node_modules/@drone/shared",
	);
	assert.equal(shared?.from, "../shared");
	assert.ok(shared.filter.includes("package.json") && shared.filter.includes("src/harness-contracts/**/*"));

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
