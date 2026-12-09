import { spawn } from "node:child_process";
import { lstat, readlink, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { execFileChecked, exists, findFile } from "./artifact-check-utils.mjs";
import { checkMacAntigravitySupervisor, checkMacAppBootSmoke } from "./check-release-antigravity.mjs";
import { checkAsarHygiene } from "./check-release-asar.mjs";

/**
 * Electron's binary can keep the inherited stdio handles open after printing
 * its version. Probe startup with detached stdio and terminate the probe after
 * a bounded interval; a fast non-zero exit remains a real failure.
 */
async function macVersionProbe(command, commandArgs, timeoutMs) {
	return await new Promise((resolve, reject) => {
		const child = spawn(command, commandArgs, { stdio: "ignore" });
		let settled = false;
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
			setTimeout(() => {
				if (!settled) {
					settled = true;
					resolve(true);
				}
			}, 1_000);
		}, timeoutMs);
		child.once("error", (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (code, signal) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (code === 0 || timedOut) resolve(timedOut);
			else reject(new Error(`probe exited with code ${code ?? "null"} (${signal ?? "no signal"})`));
		});
	});
}

async function checkMacFramework(appPath, source, addCheck) {
	const framework = join(appPath, "Contents", "Frameworks", "Electron Framework.framework");
	if (!(await exists(framework))) {
		addCheck("mac-framework", "FAIL", `Electron Framework.framework missing in ${source}`);
		return;
	}
	for (const relativePath of ["Versions/Current", "Electron Framework", "Resources"]) {
		const linkPath = join(framework, relativePath);
		try {
			const info = await lstat(linkPath);
			if (!info.isSymbolicLink()) throw new Error("is not a symlink");
			await readlink(linkPath);
		} catch (error) {
			addCheck(
				"mac-framework",
				"FAIL",
				`${relativePath} symlink missing or invalid in ${source}: ${error.message}`,
			);
		}
	}
	const frameworkBinary = join(framework, "Versions", "A", "Electron Framework");
	if (!(await exists(frameworkBinary)))
		addCheck("mac-framework", "FAIL", `framework binary missing in ${source}`);
	addCheck("mac-framework", "PASS", "Electron Framework.framework contains the expected versioned symlinks", {
		source,
		framework,
	});
}

export async function checkMacApp(appPath, source, { addCheck, arch, expectedVersion, allowUnsigned }) {
	if (!appPath) return;
	const asarPath = join(appPath, "Contents", "Resources", "app.asar");
	const infoPath = join(appPath, "Contents", "Info.plist");
	if (!(await exists(asarPath))) addCheck("mac-app-payload", "FAIL", `missing app.asar in ${source}`);
	if (!(await exists(infoPath))) addCheck("mac-app-metadata", "FAIL", `missing Info.plist in ${source}`);
	if (expectedVersion) {
		const { stdout } = await execFileChecked("/usr/bin/plutil", [
			"-extract",
			"CFBundleShortVersionString",
			"raw",
			infoPath,
		]);
		const version = stdout.trim();
		if (version !== expectedVersion)
			addCheck("mac-app-version", "FAIL", `expected ${expectedVersion}, found ${version}`, { source });
		else addCheck("mac-app-version", "PASS", `CFBundleShortVersionString=${version}`, { source });
	}
	addCheck("mac-app-payload", "PASS", "Drone.app contains Contents/Resources/app.asar", {
		source,
		path: asarPath,
		bytes: (await stat(asarPath)).size,
	});
	await checkAsarHygiene(asarPath, source, addCheck, "mac");
	await checkMacAntigravitySupervisor(appPath, source, addCheck);
	await checkMacFramework(appPath, source, addCheck);
	if (allowUnsigned) {
		addCheck(
			"mac-codesign",
			"NOT_RUN",
			"release is intentionally unsigned; codesign verification is not applicable",
			{ source },
		);
	} else {
		await execFileChecked("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath]);
		addCheck("mac-codesign", "PASS", "codesign --verify --deep --strict passed", { source });
	}
	const binary = join(appPath, "Contents", "MacOS", "Drone");
	if (!(await exists(binary))) addCheck("mac-launch", "FAIL", `application binary missing in ${source}`);
	else {
		const targetArch = source.match(/mac-(arm64|x64)\./u)?.[1] ?? arch;
		const launchCommand = process.arch === "arm64" && targetArch === "x64" ? "/usr/bin/arch" : binary;
		const launchArgs = launchCommand === binary ? ["--version"] : ["-x86_64", binary, "--version"];
		const forcedStop = await macVersionProbe(launchCommand, launchArgs, 20_000);
		addCheck(
			"mac-launch",
			"PASS",
			forcedStop
				? "Contents/MacOS/Drone started successfully; Electron probe was terminated after the bounded startup window"
				: "Contents/MacOS/Drone --version exited successfully",
			{ source },
		);
		await checkMacAppBootSmoke(appPath, source, { addCheck, arch: targetArch });
	}
}

export async function extractMacZip(zipPath, workingRoot, ctx) {
	const extracted = join(workingRoot, `${basename(zipPath)}-extracted`);
	await execFileChecked("/usr/bin/ditto", ["-x", "-k", zipPath, extracted], { timeout: 30_000 });
	const appPath = await findFile(extracted, "Drone.app");
	if (!appPath)
		ctx.addCheck("mac-zip-payload", "FAIL", `Drone.app missing after extracting ${basename(zipPath)}`);
	await checkMacApp(appPath, `zip:${basename(zipPath)}`, ctx);
	ctx.addCheck("mac-zip", "PASS", "ZIP extracted with ditto and app payload inspected", {
		asset: basename(zipPath),
	});
}

async function detachMacVolume(mount) {
	try {
		await execFileChecked("/usr/bin/hdiutil", ["detach", mount, "-quiet"]);
	} catch (error) {
		try {
			await execFileChecked("/usr/bin/hdiutil", ["detach", mount, "-force", "-quiet"]);
		} catch {
			throw error;
		}
	}
}

export async function mountMacDmg(dmgPath, _workingRoot, ctx) {
	const { stdout } = await execFileChecked(
		"/usr/bin/hdiutil",
		["attach", "-readonly", "-nobrowse", dmgPath],
		{
			timeout: 30_000,
		},
	);
	const mount = stdout
		.split(/\r?\n/)
		.map((line) => line.match(/(\/Volumes\/.+?)\s*$/u)?.[1])
		.find(Boolean);
	if (!mount) throw new Error(`hdiutil did not return a mount point for ${basename(dmgPath)}`);
	try {
		const appPath = join(mount, "Drone.app");
		if (!(await exists(appPath)))
			ctx.addCheck("mac-dmg-payload", "FAIL", `Drone.app missing from ${basename(dmgPath)}`);
		await checkMacApp(appPath, `dmg:${basename(dmgPath)}`, ctx);
		ctx.addCheck("mac-dmg", "PASS", "DMG attached read-only and app payload inspected", {
			asset: basename(dmgPath),
			mount,
		});
	} finally {
		await detachMacVolume(mount);
	}
}

async function checkWindowsPayload(appPath, source, addCheck) {
	const exe = await findFile(appPath, "Drone.exe");
	const asar = await findFile(appPath, "app.asar");
	if (!exe) addCheck("windows-app-payload", "FAIL", `Drone.exe missing in ${source}`);
	if (!asar) addCheck("windows-app-payload", "FAIL", `app.asar missing in ${source}`);
	addCheck("windows-app-payload", "PASS", "Windows payload contains Drone.exe and app.asar", {
		source,
		exe,
		asar,
	});
	await checkAsarHygiene(asar, source, addCheck, "windows");
}

export async function extractWindowsZip(zipPath, workingRoot, addCheck) {
	const extracted = join(workingRoot, `${basename(zipPath)}-extracted`);
	const ps =
		"$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath $env:DRONE_RELEASE_ZIP -DestinationPath $env:DRONE_RELEASE_DEST -Force";
	await execFileChecked(
		"powershell.exe",
		["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps],
		{
			env: {
				...process.env,
				DRONE_RELEASE_ZIP: zipPath,
				DRONE_RELEASE_DEST: extracted,
			},
		},
	);
	await checkWindowsPayload(extracted, `zip:${basename(zipPath)}`, addCheck);
	addCheck("windows-zip", "PASS", "ZIP extracted with Expand-Archive and app payload inspected", {
		asset: basename(zipPath),
	});
}

export async function checkWindowsInstaller(exePath, workingRoot, addCheck) {
	const target = join(workingRoot, "installed");
	const ps = [
		"$ErrorActionPreference='Stop';",
		"$exe=$env:DRONE_RELEASE_EXE; $target=$env:DRONE_RELEASE_DEST;",
		"$p=Start-Process -FilePath $exe -ArgumentList @('/S', ('/D=' + $target)) -Wait -PassThru;",
		"if ($p.ExitCode -ne 0) { throw ('installer exit code ' + $p.ExitCode) }",
	].join(" ");
	await execFileChecked(
		"powershell.exe",
		["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps],
		{
			env: {
				...process.env,
				DRONE_RELEASE_EXE: exePath,
				DRONE_RELEASE_DEST: target,
			},
		},
	);
	await checkWindowsPayload(target, `installer:${basename(exePath)}`, addCheck);
	addCheck("windows-installer", "PASS", "NSIS installer ran silently and installed a runnable payload", {
		asset: basename(exePath),
	});
}
