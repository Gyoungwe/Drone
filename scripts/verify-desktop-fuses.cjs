// afterAllArtifactBuild hook: read the fuse wire of every packaged app under the output directory for
// the platforms built in this run (BuildResult does not list app dirs) and fail on any electronFuses drift.
const { existsSync, readdirSync } = require("node:fs");
const { join } = require("node:path");

const FUSE_STATES = { 48: false, 49: true };

function packagedApps({ outDir, configuration, platformToTargets }) {
	const apps = [];
	for (const platform of platformToTargets.keys()) {
		const key = platform.buildConfigurationKey;
		const name = {
			mac: `${configuration.productName}.app`,
			win: `${configuration.productName}.exe`,
			linux: configuration.linux?.executableName ?? configuration.productName,
		}[key];
		for (const entry of readdirSync(outDir)) {
			const app = join(outDir, entry, name);
			if ((entry === key || entry.startsWith(`${key}-`)) && existsSync(app)) apps.push(app);
		}
	}
	return apps;
}

module.exports = async function verifyDesktopFuses(buildResult) {
	const { FuseV1Options, getCurrentFuseWire } = require("@electron/fuses");
	const { resetAdHocDarwinSignature, ...fuses } = buildResult.configuration.electronFuses ?? {};
	const expected = Object.entries(fuses);
	if (expected.length === 0) throw new Error("electronFuses is not configured");
	const apps = packagedApps(buildResult);
	if (apps.length === 0) throw new Error("No packaged app to verify electron fuses on");
	for (const app of apps) {
		const wire = await getCurrentFuseWire(app);
		for (const [name, enabled] of expected) {
			const index = FuseV1Options[name[0].toUpperCase() + name.slice(1)];
			if (index === undefined) throw new Error(`Unknown electron fuse: ${name}`);
			const actual = FUSE_STATES[wire[index]];
			if (actual !== enabled) throw new Error(`${app}: fuse ${name} is ${actual}, expected ${enabled}`);
		}
		console.log(`  • electron fuses match electronFuses  app=${app}`);
	}
};
