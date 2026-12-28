#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isMainModule } from "./is-main-module.mjs";
import {
	assertPackagedUpdaterConfig,
	mergeSha256Sums,
	nshRepoDeclaresUpdater,
	parseCommonNshPackageArgs,
	readHostEntrySha256,
	stageNshRepoWithBuildNumber,
	validateCommonNshPackageOptions,
} from "./package-nsh-macos.mjs";

export function parseWindowsPackageArgs(argv) {
	return parseCommonNshPackageArgs(argv);
}

function findWindowsAppDir(rootDir) {
	for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
		const full = join(rootDir, entry.name);
		if (entry.isFile() && entry.name.toLowerCase() === "drone.exe") {
			return dirname(full);
		}
		if (entry.isDirectory()) {
			const nested = findWindowsAppDir(full);
			if (nested) return nested;
		}
	}
	return null;
}

function createZipArchive(sourceDir, zipPath, runExec, platform) {
	rmSync(zipPath, { force: true });
	if (platform === "win32") {
		const winTar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
		runExec(winTar, ["-a", "-c", "-f", zipPath, "-C", sourceDir, "."], { stdio: "inherit" });
		return;
	}
	runExec("zip", ["-r", "-q", zipPath, "."], { cwd: sourceDir, stdio: "inherit" });
}

export function packageNshWindows(options, deps = {}) {
	const runExec = deps.execFileSync ?? execFileSync;
	const platform = deps.platform ?? process.platform;
	const { nshRepo, hostDir, outDir, nodeBin, icon, version, buildNumber, nshBin, agentDesktopBin } =
		validateCommonNshPackageOptions(options);
	const entrySha256 = readHostEntrySha256(hostDir);
	const requiresUpdaterConfig = nshRepoDeclaresUpdater(nshRepo);
	mkdirSync(outDir, { recursive: true });
	const tmpWork = mkdtempSync(join(tmpdir(), "drone-nsh-win-"));

	try {
		const nshOut = join(tmpWork, "nsh-out");
		mkdirSync(nshOut, { recursive: true });
		const packageInputDir = stageNshRepoWithBuildNumber(nshRepo, tmpWork, buildNumber);
		runExec(
			nshBin,
			[
				"package",
				"--target",
				"windows",
				"--id",
				"ai.drone.desktop",
				"--name",
				"Drone",
				"--app-version",
				version,
				"--icon",
				icon,
				"--out",
				nshOut,
				packageInputDir,
			],
			{
				env: { ...process.env, DRONE_NSH_HOST_SHA256: entrySha256, DRONE_NSH_SHELL_VERSION: version },
				stdio: "inherit",
			},
		);

		const builtDir = findWindowsAppDir(nshOut);
		if (!builtDir) throw new Error(`nsh package did not produce Drone.exe under ${nshOut}`);

		const stageDir = join(tmpWork, "Drone");
		cpSync(builtDir, stageDir, { recursive: true });
		if (requiresUpdaterConfig || buildNumber !== undefined) {
			assertPackagedUpdaterConfig(join(stageDir, "nsh"), "Windows", buildNumber);
		}
		const runtimeDir = join(stageDir, "resources", "runtime");
		const hostOutDir = join(stageDir, "resources", "host");
		mkdirSync(runtimeDir, { recursive: true });
		copyFileSync(nodeBin, join(runtimeDir, "node.exe"));
		if (agentDesktopBin) {
			const binDir = join(stageDir, "resources", "bin");
			mkdirSync(binDir, { recursive: true });
			copyFileSync(agentDesktopBin, join(binDir, "agent-desktop.exe"));
		}
		rmSync(hostOutDir, { recursive: true, force: true });
		cpSync(hostDir, hostOutDir, { recursive: true });

		const zipPath = join(outDir, "drone-windows-x64.zip");
		createZipArchive(stageDir, zipPath, runExec, platform);
		const zipSha256 = createHash("sha256").update(readFileSync(zipPath)).digest("hex");
		mergeSha256Sums(join(outDir, "SHA256SUMS"), basename(zipPath), zipSha256);

		return { zipPath, zipSha256, entrySha256, version };
	} finally {
		rmSync(tmpWork, { recursive: true, force: true });
	}
}

if (isMainModule(import.meta.url)) {
	try {
		const opts = parseWindowsPackageArgs(process.argv.slice(2));
		const result = packageNshWindows(opts);
		console.log(JSON.stringify(result, null, 2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}
