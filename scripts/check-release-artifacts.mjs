#!/usr/bin/env node
/**
 * Validate the files a release user actually downloads.
 *
 * This is intentionally separate from check-local-desktop-artifact.mjs: the
 * latter checks the Electron build tree, while this script opens the DMG/ZIP
 * or tests the Windows installer payload. It is used both before upload and
 * after downloading assets back from the GitHub draft release.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createCheckRecorder, exists, getCliArg } from "./lib/artifact-check-utils.mjs";
import {
	checkWindowsInstaller,
	extractMacZip,
	extractWindowsZip,
	mountMacDmg,
} from "./lib/check-release-platforms.mjs";
import { sha256File as sha256 } from "./lib/script-utils.mjs";

const args = process.argv.slice(2);
const usage = () =>
	console.error(
		"Usage: node scripts/check-release-artifacts.mjs --dir <assets> --platform <mac|windows> [--arch arm64|x64|both] [--version 0.33.3] [--report <path>]",
	);

const assetRoot = resolve(getCliArg(args, "--dir") ?? "");
const platform = getCliArg(args, "--platform");
const arch = getCliArg(args, "--arch");
const expectedVersion = getCliArg(args, "--version");
const reportPath = getCliArg(args, "--report");
const expectedReportPath = getCliArg(args, "--expected-report");
const allowUnsigned = process.env.DRONE_RELEASE_UNSIGNED === "true" || args.includes("--allow-unsigned");
if (
	!assetRoot ||
	!platform ||
	!["mac", "windows"].includes(platform) ||
	(arch && !["arm64", "x64", "both"].includes(arch))
) {
	usage();
	process.exitCode = 2;
}

const report = {
	schema: 1,
	kind: "drone-release-artifact-acceptance",
	mode: "installer-package",
	platform,
	arch: arch ?? null,
	expectedVersion: expectedVersion ?? null,
	assetRoot,
	checks: [],
	startedAt: new Date().toISOString(),
};

const addCheck = createCheckRecorder(report.checks, { failThrows: true });

async function filesInRoot() {
	assert(await exists(assetRoot), `asset directory does not exist: ${assetRoot}`);
	return (await readdir(assetRoot, { withFileTypes: true }))
		.filter((entry) => entry.isFile())
		.map((entry) => entry.name)
		.sort();
}

async function buildAssetManifest(files) {
	return Promise.all(
		files.map(async (name) => {
			const path = join(assetRoot, name);
			return { name, bytes: (await stat(path)).size, sha256: await sha256(path) };
		}),
	);
}

async function compareExpectedManifest() {
	if (!expectedReportPath) return;
	const expected = JSON.parse(await readFile(resolve(expectedReportPath), "utf8"));
	const expectedByName = new Map((expected.assetManifest ?? []).map((entry) => [entry.name, entry]));
	const actualNames = new Set(report.assetManifest.map((entry) => entry.name));
	for (const actual of report.assetManifest) {
		const wanted = expectedByName.get(actual.name);
		if (!wanted)
			addCheck("uploaded-byte-integrity", "FAIL", `asset was not present in build manifest: ${actual.name}`);
		if (wanted.bytes !== actual.bytes || wanted.sha256 !== actual.sha256)
			addCheck("uploaded-byte-integrity", "FAIL", `remote asset differs from build asset: ${actual.name}`, {
				actual,
				expected: wanted,
			});
	}
	for (const wanted of expected.assetManifest ?? []) {
		if (!actualNames.has(wanted.name))
			addCheck(
				"uploaded-byte-integrity",
				"FAIL",
				`build asset was not downloaded from release: ${wanted.name}`,
			);
	}
	addCheck("uploaded-byte-integrity", "PASS", "downloaded release assets match the build manifest", {
		assets: report.assetManifest.map((entry) => entry.name),
	});
}

function requireAsset(files, name) {
	if (!files.includes(name)) addCheck("required-asset", "FAIL", `missing ${name}`, { name });
	return join(assetRoot, name);
}

async function main() {
	const files = await filesInRoot();
	report.assets = files;
	report.assetManifest = await buildAssetManifest(files);
	await compareExpectedManifest();
	const workingRoot = await mkdtemp(join(tmpdir(), "drone-release-acceptance-"));
	try {
		if (platform === "mac") {
			const selectedArch =
				arch === "both"
					? ["arm64", "x64"]
					: [
							arch ??
								files
									.find((name) => /^drone-mac-(arm64|x64)\.zip$/u.test(name))
									?.match(/^drone-mac-(arm64|x64)\./u)?.[1],
						];
			if (selectedArch.some((item) => !item))
				addCheck("mac-arch", "FAIL", "cannot determine macOS architecture");
			const macCtx = { addCheck, arch, expectedVersion, allowUnsigned };
			for (const item of selectedArch) {
				const zip = requireAsset(files, `drone-mac-${item}.zip`);
				const dmg = requireAsset(files, `drone-mac-${item}.dmg`);
				await extractMacZip(zip, workingRoot, macCtx);
				await mountMacDmg(dmg, workingRoot, macCtx);
			}
		} else {
			const zip = requireAsset(files, "drone-windows-x64.zip");
			const exe = requireAsset(files, "drone-windows-x64.exe");
			await extractWindowsZip(zip, workingRoot, addCheck);
			await checkWindowsInstaller(exe, workingRoot, addCheck);
		}
		report.finishedAt = new Date().toISOString();
		report.status = "PASS";
	} finally {
		await rm(workingRoot, { recursive: true, force: true });
	}
}

try {
	if (process.exitCode !== 2) await main();
} catch (error) {
	report.finishedAt = new Date().toISOString();
	report.status = "FAIL";
	report.error = error instanceof Error ? error.message : String(error);
	if (report.checks.every((check) => check.status !== "FAIL"))
		report.checks.push({ id: "command", status: "FAIL", detail: report.error });
	process.exitCode = 1;
} finally {
	if (reportPath) {
		await mkdir(resolve(reportPath, ".."), { recursive: true });
		await writeFile(resolve(reportPath), `${JSON.stringify(report, null, 2)}\n`, "utf8");
	}
	console.log(JSON.stringify(report, null, 2));
}
