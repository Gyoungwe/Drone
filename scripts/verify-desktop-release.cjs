// Runs before electron-builder packages resources, including direct builder invocations.
// Called without a context by scripts/check-research-packaging.cjs, so it targets the host then.
const { execFileSync } = require("node:child_process");
const { mkdirSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "..");
const presetDir = join(root, "packages/desktop/bundled-preset");

function runNode(script, args) {
	execFileSync(process.execPath, [join(__dirname, script), ...args], { cwd: root, stdio: "inherit" });
}

module.exports = async function verifyDesktopRelease(context) {
	const { stagePluginRuntime } = await import("./stage-plugin-runtime.mjs");
	const { Arch } = require("builder-util");
	const platform = context?.electronPlatformName ?? process.platform;
	const arch = context ? Arch[context.arch] : process.arch;
	await stagePluginRuntime(platform, arch);
	// Verify staged pi-packages match package.json/package-lock.json (MCP uses Pi 1.7 native runtime).
	runNode("stage-pi-packages.mjs", ["--check"]);
	// The bundled pure Pi extensions must be the locked Release assets (tag, SHA-256, entries).
	runNode("stage-extension-packages.mjs", ["--check"]);
	// The optional preset resource must exist even when no preset is configured (D-P6-1=A).
	mkdirSync(presetDir, { recursive: true });
	if (process.env.DRONE_PRESET_MANIFEST) {
		runNode("stage-preset.mjs", [process.env.DRONE_PRESET_MANIFEST, "--out", presetDir, "--check"]);
	}
	execFileSync(
		process.env.PYTHON || "python",
		[join(__dirname, "sync-research-skills.py"), "--sources", "nature", "scientific", "--check"],
		{ cwd: root, stdio: "inherit" },
	);
};
