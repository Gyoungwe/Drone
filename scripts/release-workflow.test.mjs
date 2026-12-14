import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { parse as parseYaml } from "yaml";
import { REPO_ROOT } from "./lib/script-utils.mjs";

const WORKFLOWS_DIR = join(REPO_ROOT, ".github/workflows");

function readWorkflow(name) {
	const raw = readFileSync(join(WORKFLOWS_DIR, name), "utf8");
	return { raw, parsed: parseYaml(raw) };
}

function collectRunSteps(parsed) {
	const runs = [];
	for (const [jobName, job] of Object.entries(parsed.jobs ?? {})) {
		for (const step of job?.steps ?? []) {
			if (typeof step?.run === "string") {
				runs.push({ jobName, stepName: step.name ?? "(unnamed)", run: step.run });
			}
		}
	}
	return runs;
}

test("all release-related GitHub Actions workflows parse as valid YAML", () => {
	for (const name of [
		"release.yml",
		"release-electron-archived.yml",
		"windows-signpath.yml",
		"android-apk.yml",
	]) {
		const { parsed } = readWorkflow(name);
		assert.equal(typeof parsed, "object", `${name} must parse to an object`);
		assert.ok(parsed.on, `${name} must declare triggers`);
		assert.ok(parsed.jobs && Object.keys(parsed.jobs).length > 0, `${name} must declare jobs`);
	}
});

test("zero workflows rely on github.event_name == 'workflow_call' (use inputs.tag != '' instead)", () => {
	const files = readdirSync(WORKFLOWS_DIR).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"));
	assert.ok(files.length >= 4);
	for (const name of files) {
		const raw = readFileSync(join(WORKFLOWS_DIR, name), "utf8");
		assert.doesNotMatch(
			raw,
			/github\.event_name\s*==\s*['"]workflow_call['"]/,
			`${name} must never check github.event_name == 'workflow_call'`,
		);
	}
});

test("release-electron-archived.yml has no push trigger, least-privilege top-level permissions, and keeps manual workflow_dispatch", () => {
	const { parsed } = readWorkflow("release-electron-archived.yml");
	assert.deepEqual(parsed.permissions, { contents: "read" });
	assert.equal("push" in (parsed.on ?? {}), false, "archived Electron workflow must not trigger on push");
	assert.ok(
		"workflow_dispatch" in (parsed.on ?? {}),
		"archived Electron workflow must keep workflow_dispatch",
	);
});

test("release.yml enforces least-privilege permissions, NSH packaging scripts, and SHA-256 verified nsh 0.9.0", () => {
	const { raw, parsed } = readWorkflow("release.yml");
	assert.deepEqual(parsed.permissions, { contents: "read" });

	const runs = collectRunSteps(parsed);
	const allRunText = runs.map((entry) => entry.run).join("\n");

	for (const requiredScript of [
		"build-nsh-host-bundle.mjs",
		"build-nsh-hot-update.mjs",
		"package-nsh-macos.mjs",
		"package-nsh-windows.mjs",
		"check-nsh-release-artifacts.mjs",
		"generate-homebrew-cask.mjs",
	]) {
		assert.ok(allRunText.includes(requiredScript), `release.yml must invoke ${requiredScript}`);
	}
	assert.ok(
		raw.includes("secrets.DRONE_CORE_UPDATE_PRIVATE_KEY"),
		"release.yml must reuse secrets.DRONE_CORE_UPDATE_PRIVATE_KEY for NSH hot-update signing",
	);
	assert.match(allRunText, /generate-homebrew-cask\.mjs[\s\S]*--arm64-only/);

	// Enforce pinned SHA-256 verification for both macOS and Windows nsh 0.9.0 archives.
	assert.equal(parsed.env?.NSH_VERSION, "0.9.0");
	assert.equal(
		parsed.env?.NSH_MACOS_SHA256,
		"eed54ce5bdcafee33fcc99d63203b5bfcae478cb805c72df35c8b65aa27a9913",
	);
	assert.equal(
		parsed.env?.NSH_WINDOWS_SHA256,
		"2fded0e8d9634a81e4d9cabba297a7e1a17786664f318eb19851c873e856a8c4",
	);
	assert.match(allRunText, /shasum -a 256/);
	assert.match(allRunText, /Get-FileHash[\s\S]*-Algorithm SHA256/);

	// Ensure no residual Electron artifact assumptions remain in the NSH release workflow.
	for (const legacyToken of ["latest-mac.yml", ".blockmap", "drone-mac-x64.dmg", "electron-builder"]) {
		assert.equal(raw.includes(legacyToken), false, `release.yml must not reference legacy ${legacyToken}`);
	}

	// Ensure homebrew-cask and website skip prereleases and dry_run, and prepare validates version before pushing a tag.
	assert.match(String(parsed.jobs?.["homebrew-cask"]?.if ?? ""), /prerelease\s*!=\s*'true'/);
	assert.match(String(parsed.jobs?.["homebrew-cask"]?.if ?? ""), /dry_run\s*!=\s*'true'/);
	assert.match(String(parsed.jobs?.website?.if ?? ""), /prerelease\s*!=\s*'true'/);
	const prepareSteps = (parsed.jobs?.prepare?.steps ?? []).map((s) => s.name ?? "");
	const validateIdx = prepareSteps.findIndex((n) =>
		n.includes("Validate release tag matches package version"),
	);
	const tagIdx = prepareSteps.findIndex((n) => n.includes("Create or verify release tag"));
	assert.ok(
		validateIdx >= 0 && tagIdx >= 0 && validateIdx < tagIdx,
		"prepare must validate version before creating/pushing git tag",
	);
});

test("all 4 release-related workflows avoid inline GitHub expression interpolation in run steps", () => {
	for (const name of [
		"release.yml",
		"release-electron-archived.yml",
		"windows-signpath.yml",
		"android-apk.yml",
	]) {
		const { parsed } = readWorkflow(name);
		for (const { jobName, stepName, run } of collectRunSteps(parsed)) {
			assert.doesNotMatch(
				run,
				/\$\{\{/,
				`${name} job "${jobName}" step "${stepName}" must pass GitHub expressions via env: instead of inline run:`,
			);
		}
	}
});

test("windows-signpath.yml and android-apk.yml gate workflow_call via inputs.tag != '', validate semver tags, and target NSH artifacts", () => {
	const win = readWorkflow("windows-signpath.yml");
	const apk = readWorkflow("android-apk.yml");

	assert.match(win.raw, /inputs\.tag\s*!=\s*''/);
	assert.match(apk.raw, /inputs\.tag\s*!=\s*''/);
	assert.match(win.raw, /\^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+/);
	assert.match(apk.raw, /\^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+/);
	assert.ok(
		win.raw.includes("drone-windows-x64.zip"),
		"windows-signpath.yml must target drone-windows-x64.zip",
	);
	assert.equal(
		win.raw.includes("npm run dist -w packages/desktop"),
		false,
		"windows-signpath.yml must not build legacy Electron NSIS installer",
	);
	assert.deepEqual(win.parsed.permissions, { contents: "read" });
	assert.deepEqual(apk.parsed.permissions, { contents: "read" });
	// Enforce UTF-8 without BOM + LF writer for SHA256SUMS compatibility with sha256sum -c.
	assert.match(win.raw, /System\.Text\.UTF8Encoding\(\$false\)/);
	assert.match(win.raw, /-join "`n"\)\s*\+\s*"`n"/);
	assert.doesNotMatch(win.raw, /Set-Content[\s\S]*SHA256SUMS/);
});

test("release.yml checks out Gyoungwe/drone-nsh with persist-credentials: false and public-repo token fallback", () => {
	const { parsed } = readWorkflow("release.yml");
	const nshCheckouts = [];
	for (const [jobName, job] of Object.entries(parsed.jobs ?? {})) {
		for (const step of job?.steps ?? []) {
			if (step?.with?.repository === "Gyoungwe/drone-nsh") {
				nshCheckouts.push({ jobName, with: step.with });
			}
		}
	}
	assert.equal(nshCheckouts.length, 2, "both build-macos and build-windows must checkout Gyoungwe/drone-nsh");
	for (const entry of nshCheckouts) {
		assert.equal(
			entry.with["persist-credentials"],
			false,
			`${entry.jobName} drone-nsh checkout must set persist-credentials: false`,
		);
		assert.match(
			String(entry.with.token ?? ""),
			/secrets\.DRONE_NSH_TOKEN\s*\|\|\s*github\.token/,
			`${entry.jobName} drone-nsh checkout must fall back to github.token when DRONE_NSH_TOKEN is unset`,
		);
	}
});

test("release.yml build-windows resolves single NODE_BIN via node -p process.execPath instead of Get-Command array", () => {
	const { raw, parsed } = readWorkflow("release.yml");
	assert.doesNotMatch(
		raw,
		/\(Get-Command\s+node\b/i,
		"release.yml must not use array-returning (Get-Command node ...).Source",
	);
	const winSteps = parsed.jobs?.["build-windows"]?.steps ?? [];
	const pkgStep = winSteps.find((s) => String(s?.run ?? "").includes("package-nsh-windows.mjs"));
	assert.ok(pkgStep, "build-windows must have a package-nsh-windows.mjs step");
	assert.match(
		pkgStep.run,
		/\$NODE_BIN\s*=\s*\(node -p "process\.execPath"\)\.Trim\(\)/,
		'build-windows must resolve $NODE_BIN via (node -p "process.execPath").Trim()',
	);
});

test("release.yml grants post-upload-verify contents: write for draft release downloads while keeping top-level contents: read", () => {
	const { parsed } = readWorkflow("release.yml");
	assert.equal(
		parsed.permissions?.contents,
		"read",
		"release.yml top-level permissions.contents must remain read",
	);
	assert.equal(
		parsed.jobs?.["post-upload-verify"]?.permissions?.contents,
		"write",
		"post-upload-verify must grant contents: write to download assets from a draft release",
	);
});
