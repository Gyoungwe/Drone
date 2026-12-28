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

function assertPublicNshInstallStep(parsed, jobName, label) {
	const installStep = (parsed.jobs?.[jobName]?.steps ?? []).find((s) =>
		String(s?.name ?? "").includes("Install nsh toolchain"),
	);
	assert.ok(installStep, `${label} must define an Install nsh toolchain step`);
	assert.match(
		String(installStep.env?.GH_TOKEN ?? ""),
		/^\$\{\{\s*github\.token\s*\}\}$/,
		`${label} must download public longbridge/nsh release assets with github.token`,
	);
}

test("all GitHub Actions workflows parse as valid YAML", () => {
	for (const name of ["ci.yml", "release.yml", "hot-channel.yml", "windows-signpath.yml"]) {
		const { parsed } = readWorkflow(name);
		assert.equal(typeof parsed, "object", `${name} must parse to an object`);
		assert.ok(parsed.on, `${name} must declare triggers`);
		assert.ok(parsed.jobs && Object.keys(parsed.jobs).length > 0, `${name} must declare jobs`);
	}
});

test("zero workflows rely on github.event_name == 'workflow_call' (use inputs.tag != '' instead)", () => {
	const files = readdirSync(WORKFLOWS_DIR).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"));
	assert.ok(files.length >= 3);
	for (const name of files) {
		const raw = readFileSync(join(WORKFLOWS_DIR, name), "utf8");
		assert.doesNotMatch(
			raw,
			/github\.event_name\s*==\s*['"]workflow_call['"]/,
			`${name} must never check github.event_name == 'workflow_call'`,
		);
	}
});

test("release.yml enforces least-privilege permissions, NSH packaging scripts, and SHA-256 verified nsh v0.11.1", () => {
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
	assert.match(allRunText, /aborting release to avoid build rollback/);
	assert.equal(
		allRunText.includes("catch { console.log(0); }"),
		false,
		"release.yml must fail closed instead of defaulting PREV_HOT_SEQ to 0 on parse failure",
	);
	assert.match(allRunText, /generate-homebrew-cask\.mjs[\s\S]*--arm64-only/);

	// Enforce pinned SHA-256 verification for both macOS and Windows official longbridge/nsh toolchain archives.
	assert.equal(parsed.env?.NSH_TOOLCHAIN_REPO, "longbridge/nsh");
	assert.equal(parsed.env?.NSH_TOOLCHAIN_TAG, "v0.11.1");
	assert.equal(
		parsed.env?.NSH_MACOS_SHA256,
		"d9256eac09a4ace10a65efadf1b0251a7bd8da655676c7fa828d42bcad7ecbbd",
	);
	assert.equal(
		parsed.env?.NSH_WINDOWS_SHA256,
		"1fd76c6694523373cdcc0e7fdc9c9c18d3e8d4e8bd88e7c925d0a51134435be6",
	);
	assert.equal(raw.includes("31e5a00"), false, "release.yml must not reference legacy nightly 31e5a00");
	assertPublicNshInstallStep(parsed, "build-macos", "release.yml build-macos");
	assertPublicNshInstallStep(parsed, "build-windows", "release.yml build-windows");
	assert.match(allRunText, /gh release download "\$env:NSH_TOOLCHAIN_TAG" --repo "\$env:NSH_TOOLCHAIN_REPO"/);
	assert.equal(
		raw.includes('$NSH_TOOLCHAIN_TAG" --repo "$NSH_TOOLCHAIN_REPO" --pattern $env:ARCHIVE'),
		false,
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

test("all release-related workflows avoid inline GitHub expression interpolation in run steps", () => {
	for (const name of ["release.yml", "windows-signpath.yml", "hot-channel.yml"]) {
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

test("windows-signpath.yml gates workflow_call via inputs.tag != '', validates semver tags, and targets NSH artifacts", () => {
	const win = readWorkflow("windows-signpath.yml");

	assert.match(win.raw, /inputs\.tag\s*!=\s*''/);
	assert.match(win.raw, /\^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+/);
	assert.ok(
		win.raw.includes("drone-windows-x64.zip"),
		"windows-signpath.yml must target drone-windows-x64.zip",
	);
	assert.deepEqual(win.parsed.permissions, { contents: "read" });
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

test("hot-channel.yml uses official longbridge/nsh v0.11.1 toolchain and inherits the builder shell minimum", () => {
	const { raw, parsed } = readWorkflow("hot-channel.yml");
	assert.equal(parsed.env?.NSH_TOOLCHAIN_REPO, "longbridge/nsh");
	assert.equal(parsed.env?.NSH_TOOLCHAIN_TAG, "v0.11.1");
	assert.equal(
		parsed.env?.NSH_MACOS_SHA256,
		"d9256eac09a4ace10a65efadf1b0251a7bd8da655676c7fa828d42bcad7ecbbd",
	);
	assert.equal(raw.includes("31e5a00"), false, "hot-channel.yml must not reference legacy nightly 31e5a00");
	assertPublicNshInstallStep(parsed, "publish-hot-latest", "hot-channel.yml");
	assert.match(raw, /shasum -a 256/);
	assert.doesNotMatch(raw, /--min-shell-version/);
	assert.match(raw, /trap cleanup_keys EXIT INT TERM/);
	assert.match(raw, /Both NSH_PKG_RELEASE_KEY and NSH_PKG_RELEASE_CERT must be configured together/);
	assert.match(raw, /unset NSH_PKG_RELEASE_KEY NSH_PKG_RELEASE_CERT/);
});

test("release.yml computes monotonic u32 build_number from hot-latest seq and uiPackage.build", () => {
	const { raw, parsed } = readWorkflow("release.yml");
	const allRunText = collectRunSteps(parsed)
		.map((entry) => entry.run)
		.join("\n");
	assert.match(raw, /m\.uiPackage\.build/);
	assert.match(raw, /invalid uiPackage\.build/);
	assert.match(raw, /4294967295/);
	assert.match(allRunText, /gh api --include "repos\/\$\{REPO\}\/releases\/tags\/hot-latest"/);
	assert.match(allRunText, /\[ "\$HOT_STATUS" = "404" \]/);
	assert.match(
		allRunText,
		/check-nsh-release-artifacts\.mjs --dist dist-nsh --platform macos --require-updater-config --expected-build-number "\$BUILD_NUM"/,
	);
	assert.match(
		allRunText,
		/check-nsh-release-artifacts\.mjs --dist dist-nsh --platform windows --require-updater-config --expected-build-number "\$env:BUILD_NUM"/,
	);
});

test("release.yml resolves nsh_ref to an immutable 40-char nsh_sha and checks it out on both platforms", () => {
	const { parsed } = readWorkflow("release.yml");
	const resolveJob = parsed.jobs?.resolve;
	assert.match(
		String(resolveJob?.outputs?.nsh_sha ?? ""),
		/^\$\{\{\s*steps\.pick\.outputs\.nsh_sha\s*\}\}$/,
		"resolve job must expose nsh_sha output",
	);
	const pickStep = (resolveJob?.steps ?? []).find((s) => s?.id === "pick");
	assert.ok(pickStep && typeof pickStep.run === "string", "resolve job must define pick step");
	assert.match(
		String(pickStep.env?.NSH_TOKEN ?? ""),
		/secrets\.DRONE_NSH_TOKEN\s*\|\|\s*github\.token/,
		"resolve pick step must pass DRONE_NSH_TOKEN with github.token fallback",
	);
	assert.match(pickStep.run, /\^\[0-9a-fA-F\]\{40\}\$/);
	assert.match(pickStep.run, /gh api "repos\/Gyoungwe\/drone-nsh\/commits\/\$\{NSH_REF\}" --jq '\.sha'/);
	assert.match(pickStep.run, /\^\[0-9a-f\]\{40\}\$/);
	assert.match(pickStep.run, /echo "nsh_sha=\$NSH_SHA"/);

	for (const jobName of ["build-macos", "build-windows"]) {
		const checkout = (parsed.jobs?.[jobName]?.steps ?? []).find(
			(s) => s?.with?.repository === "Gyoungwe/drone-nsh",
		);
		assert.ok(checkout, `${jobName} must checkout Gyoungwe/drone-nsh`);
		assert.match(
			String(checkout.with?.ref ?? ""),
			/^\$\{\{\s*needs\.resolve\.outputs\.nsh_sha\s*\}\}$/,
			`${jobName} must checkout resolved immutable nsh_sha instead of mutable nsh_ref`,
		);
	}
});

test("release.yml seeds nsh Cargo.lock and enforces sync-nsh-protocol --check before packaging on both platforms", () => {
	const { parsed } = readWorkflow("release.yml");
	for (const [jobName, pkgScript] of [
		["build-macos", "package-nsh-macos.mjs"],
		["build-windows", "package-nsh-windows.mjs"],
	]) {
		const steps = parsed.jobs?.[jobName]?.steps ?? [];
		const checkoutIdx = steps.findIndex((s) => s?.with?.repository === "Gyoungwe/drone-nsh");
		const cacheIdx = steps.findIndex((s) =>
			String(s?.name ?? "").includes("Cache nsh and Rust build artifacts"),
		);
		const gateIdx = steps.findIndex(
			(s) =>
				typeof s?.run === "string" &&
				s.run.includes("node .local/drone-nsh/scripts/seed-nsh-cargo-lock.mjs") &&
				s.run.includes("node scripts/sync-nsh-protocol.mjs --target .local/drone-nsh --check"),
		);
		const pkgIdx = steps.findIndex((s) => String(s?.run ?? "").includes(pkgScript));
		assert.ok(checkoutIdx >= 0, `${jobName} must checkout drone-nsh`);
		assert.ok(cacheIdx > checkoutIdx, `${jobName} must restore Rust build cache after checkout`);
		assert.ok(
			gateIdx > cacheIdx && gateIdx < pkgIdx,
			`${jobName} must run seed-nsh-cargo-lock.mjs and sync-nsh-protocol.mjs --check after cache restore and before ${pkgScript}`,
		);
		if (jobName === "build-windows") {
			assert.match(steps[gateIdx].run, /\$LASTEXITCODE\s+-ne\s+0/);
		}
	}
});

test("windows-signpath.yml post-sign verification enforces --require-updater-config and hot-channel.yml prefers Drone version", () => {
	const win = readWorkflow("windows-signpath.yml");
	assert.match(
		win.raw,
		/node scripts\/check-nsh-release-artifacts\.mjs --dist windows-signed-dist --platform windows --require-updater-config/,
	);
	assert.match(win.raw, /inputs\.tag\s*!=\s*''/);

	const hot = readWorkflow("hot-channel.yml");
	assert.match(hot.raw, /version:\s*version\s*\|\|\s*parsed\.version/);
	assert.doesNotMatch(hot.raw, /version:\s*parsed\.version\s*\|\|\s*version/);
});
