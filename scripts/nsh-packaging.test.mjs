import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildNshHostBundle } from "./build-nsh-host-bundle.mjs";
import {
	assertSafeZipArchive,
	checkNshReleaseArtifacts,
	verifyHostDirIntegrity,
	verifyMacAppStructure,
	verifyMacDmgArtifact,
	verifySha256Sums,
	verifyWindowsZipArtifact,
} from "./check-nsh-release-artifacts.mjs";
import { packageNshMacos } from "./package-nsh-macos.mjs";
import { packageNshWindows } from "./package-nsh-windows.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function createFakeHostDir(root) {
	const hostDir = join(root, "host");
	const agentsDir = join(hostDir, "harness", "agents");
	const harnessDir = join(hostDir, "extension-packages/node_modules/@gyoungwe/drone-harness");
	mkdirSync(agentsDir, { recursive: true });
	mkdirSync(harnessDir, { recursive: true });
	const entryBytes = Buffer.from("console.log('nsh-host');\n");
	const agentBytes = Buffer.from("# main agent\n");
	writeFileSync(join(hostDir, "nsh-host.mjs"), entryBytes);
	writeFileSync(join(agentsDir, "main.md"), agentBytes);
	writeFileSync(join(harnessDir, "package.json"), '{"name":"@gyoungwe/drone-harness","version":"0.1.0"}');
	const entrySha256 = sha256(entryBytes);
	const manifest = {
		schemaVersion: 1,
		entry: "nsh-host.mjs",
		entrySha256,
		agents: { "main.md": sha256(agentBytes) },
		builtAt: "2026-12-14T00:00:00.000Z",
	};
	writeFileSync(join(hostDir, "host-manifest.json"), JSON.stringify(manifest));
	return { hostDir, entrySha256 };
}

test("buildNshHostBundle produces standalone host bundle and passes --self-check", async () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nsh-bundle-test-"));
	try {
		const outDir = join(dir, "host");
		const result = await buildNshHostBundle({ out: outDir, allowUnstagedExtensions: true });
		assert.match(result.entrySha256, /^[0-9a-f]{64}$/);
		assert.equal(result.selfCheck.ok, true);
		assert.equal(result.selfCheck.mode, "packaged");
		assert.equal(result.selfCheck.agentsVerified, 5);
		assert.equal(result.selfCheck.harnessVerified, true);
		assert.ok(existsSync(join(outDir, "nsh-host.mjs")) && existsSync(join(outDir, "host-manifest.json")));

		const verified = verifyHostDirIntegrity(outDir);
		assert.equal(verified.entrySha256, result.entrySha256);
		assert.equal(verified.agentsCount, 5);

		// Packaged fail-closed checks: missing, empty, or tampered DRONE_NSH_HOST_SHA256 must fail.
		const baseEnv = { HOME: dir, USERPROFILE: dir, DRONE_NSH_PACKAGED: "1" };
		for (const extraEnv of [{}, { DRONE_NSH_HOST_SHA256: "" }, { DRONE_NSH_HOST_SHA256: "0".repeat(64) }]) {
			assert.throws(() =>
				execFileSync(process.execPath, ["--disable-sigusr1", result.entryPath, "--self-check"], {
					cwd: outDir,
					env: { ...baseEnv, ...extraEnv },
					stdio: "pipe",
				}),
			);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("packageNshMacos injects DRONE_NSH_HOST_SHA256, embeds runtime/host, ad-hoc signs, and writes SHA256SUMS", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nsh-mac-pkg-test-"));
	try {
		const nshRepo = join(dir, "drone-nsh");
		const outDir = join(dir, "dist");
		const nodeBin = join(dir, "fake-node");
		const iconPath = join(dir, "icon.png");
		mkdirSync(nshRepo, { recursive: true });
		writeFileSync(nodeBin, "fake-node-binary");
		writeFileSync(iconPath, "fake-icon");
		const { hostDir, entrySha256 } = createFakeHostDir(dir);

		const calls = [];
		const mockExec = (cmd, args, opts) => {
			calls.push({ cmd, args, env: opts?.env });
			if (cmd === "nsh") {
				const contentsDir = join(args[args.indexOf("--out") + 1], "Drone.app", "Contents");
				mkdirSync(join(contentsDir, "MacOS"), { recursive: true });
				writeFileSync(join(contentsDir, "MacOS", "Drone"), "fake-macho");
				writeFileSync(join(contentsDir, "Info.plist"), "<plist><dict/></plist>");
			} else if (cmd === "hdiutil") {
				const dmgOut = args[args.length - 1];
				writeFileSync(dmgOut, "fake-dmg-bytes");
			}
		};

		const result = packageNshMacos(
			{ nshRepo, hostDir, version: "0.39.5", out: outDir, nodeBin, icon: iconPath },
			{
				execFileSync: mockExec,
				symlinkSync: process.platform === "win32" ? () => undefined : symlinkSync,
			},
		);

		assert.equal(calls[0].cmd, "nsh");
		assert.deepEqual(calls[0].args.slice(0, 5), ["package", "--target", "macos", "--sign", "-"]);
		assert.equal(calls[0].env?.DRONE_NSH_HOST_SHA256, entrySha256);
		assert.equal(calls[0].env?.DRONE_NSH_SHELL_VERSION, "0.39.5");
		assert.ok(calls.some((c) => c.cmd === "codesign" && c.args.includes("--sign") && c.args.includes("-")));
		assert.ok(calls.some((c) => c.cmd === "codesign" && c.args.includes("--verify")));
		assert.ok(existsSync(join(result.appPath, "Contents", "Resources", "runtime", "node")));
		assert.ok(existsSync(join(result.appPath, "Contents", "Resources", "host", "nsh-host.mjs")));
		assert.equal(verifySha256Sums(outDir).length, 1);
		const appCheck = verifyMacAppStructure(result.appPath, { skipCodesign: true });
		assert.equal(appCheck.host.entrySha256, entrySha256);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("packageNshWindows embeds node.exe and host, creates zip, and checkNshReleaseArtifacts detects tampering", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nsh-win-pkg-test-"));
	try {
		const nshRepo = join(dir, "drone-nsh");
		const outDir = join(dir, "dist");
		const nodeBin = join(dir, "fake-node.exe");
		const iconPath = join(dir, "icon.png");
		mkdirSync(nshRepo, { recursive: true });
		writeFileSync(nodeBin, "fake-node-exe");
		writeFileSync(iconPath, "fake-icon");
		const { hostDir, entrySha256 } = createFakeHostDir(dir);

		const mockExec = (cmd, args, opts) => {
			if (cmd === "nsh") {
				assert.equal(opts?.env?.DRONE_NSH_HOST_SHA256, entrySha256);
				assert.equal(opts?.env?.DRONE_NSH_SHELL_VERSION, "0.39.5");
				const outIdx = args.indexOf("--out");
				const appDir = join(args[outIdx + 1], "Drone");
				mkdirSync(appDir, { recursive: true });
				writeFileSync(join(appDir, "Drone.exe"), "fake-pe-binary");
				return;
			}
			execFileSync(cmd, args, opts);
		};

		const result = packageNshWindows(
			{ nshRepo, hostDir, version: "0.39.5", out: outDir, nodeBin, icon: iconPath },
			{ execFileSync: mockExec },
		);
		assert.ok(existsSync(result.zipPath));
		const report = checkNshReleaseArtifacts({ dir: outDir, platform: "windows" });
		assert.equal(report.ok, true);
		assert.equal(report.windowsZip.host.entrySha256, entrySha256);
		assert.throws(
			() => checkNshReleaseArtifacts({ dir: outDir, platform: "macos" }),
			/Missing required macOS release artifact|SHA256SUMS verified zero files/,
		);

		// Multi-platform SHA256SUMS (as downloaded from GitHub Release by windows-signpath.yml):
		// --platform windows must validate all lines' syntax, tolerate absent macOS DMG, and still fail on --platform all or unknown missing assets.
		const sumsPath = join(outDir, "SHA256SUMS");
		const originalWinSums = readFileSync(sumsPath, "utf8").trim();
		const fakeMacHash = "a".repeat(64);
		writeFileSync(sumsPath, `${fakeMacHash}  drone-mac-arm64.dmg\n${originalWinSums}\n`, "utf8");
		const multiReport = checkNshReleaseArtifacts({ dir: outDir, platform: "windows" });
		assert.equal(multiReport.ok, true);
		assert.equal(multiReport.sha256Sums.length, 1);
		assert.equal(multiReport.sha256Sums[0].name, "drone-windows-x64.zip");
		assert.throws(
			() => checkNshReleaseArtifacts({ dir: outDir, platform: "all" }),
			/Missing release asset drone-mac-arm64\.dmg/,
		);
		writeFileSync(sumsPath, `${fakeMacHash}  unknown-asset.bin\n${originalWinSums}\n`, "utf8");
		assert.throws(
			() => checkNshReleaseArtifacts({ dir: outDir, platform: "windows" }),
			/Missing release asset unknown-asset\.bin/,
		);
		writeFileSync(sumsPath, `not-a-valid-hash  drone-mac-arm64.dmg\n${originalWinSums}\n`, "utf8");
		assert.throws(
			() => checkNshReleaseArtifacts({ dir: outDir, platform: "windows" }),
			/Invalid SHA256SUMS line/,
		);

		// Tamper with SHA256SUMS and confirm strict rejection.
		writeFileSync(sumsPath, `${"f".repeat(64)}  drone-windows-x64.zip\n`, "utf8");
		assert.throws(() => checkNshReleaseArtifacts({ dir: outDir }), /SHA-256 mismatch/);

		// Tamper with host entry and confirm verifyHostDirIntegrity rejects it.
		writeFileSync(join(hostDir, "nsh-host.mjs"), "console.log('tampered');\n", "utf8");
		assert.throws(() => verifyHostDirIntegrity(hostDir), /Host entry SHA-256 mismatch/);
		assert.ok(readFileSync(sumsPath, "utf8").includes("drone-windows-x64.zip"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function buildSyntheticZip({
	cdName,
	localName = cdName,
	hostOs = 3,
	unixMode = 0o100644,
	entryCount = 1,
	cdOffsetOverride,
	comment = Buffer.alloc(0),
}) {
	const localNameBuf = Buffer.from(localName, "utf8");
	const lfh = Buffer.alloc(30 + localNameBuf.length);
	lfh.writeUInt32LE(0x04034b50, 0);
	lfh.writeUInt16LE(localNameBuf.length, 26);
	localNameBuf.copy(lfh, 30);

	const cdNameBuf = Buffer.from(cdName, "utf8");
	const cd = Buffer.alloc(46 + cdNameBuf.length);
	cd.writeUInt32LE(0x02014b50, 0);
	cd.writeUInt16LE((hostOs << 8) | 20, 4);
	cd.writeUInt16LE(cdNameBuf.length, 28);
	cd.writeUInt32LE((unixMode << 16) >>> 0, 38);
	cd.writeUInt32LE(0, 42);
	cdNameBuf.copy(cd, 46);

	const eocd = Buffer.alloc(22 + comment.length);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entryCount, 8);
	eocd.writeUInt16LE(entryCount, 10);
	eocd.writeUInt32LE(cd.length, 12);
	eocd.writeUInt32LE(cdOffsetOverride ?? lfh.length, 16);
	eocd.writeUInt16LE(comment.length, 20);
	comment.copy(eocd, 22);
	return Buffer.concat([lfh, cd, eocd]);
}

test("assertSafeZipArchive rejects zip-slip, symlinks, ZIP64 sentinels, fake EOCD, and LFH mismatch", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nsh-zipslip-test-"));
	try {
		const checkReject = (fileName, buf, pattern) => {
			const zipPath = join(dir, fileName);
			writeFileSync(zipPath, buf);
			assert.throws(() => assertSafeZipArchive(zipPath), pattern);
		};
		checkReject("trav.zip", buildSyntheticZip({ cdName: "../evil.txt" }), /path traversal/);
		checkReject("abs.zip", buildSyntheticZip({ cdName: "/etc/passwd" }), /path traversal/);
		checkReject("drive.zip", buildSyntheticZip({ cdName: "C:\\Windows\\evil.dll" }), /path traversal/);
		checkReject("mixed.zip", buildSyntheticZip({ cdName: "a\\..\\..\\evil.txt" }), /path traversal/);
		checkReject(
			"symlink-unix.zip",
			buildSyntheticZip({ cdName: "link", hostOs: 3, unixMode: 0o120777 }),
			/symlink entry/,
		);
		checkReject(
			"symlink-spoof-os.zip",
			buildSyntheticZip({ cdName: "link", hostOs: 0, unixMode: 0o120777 }),
			/symlink entry/,
		);
		checkReject("zip64.zip", buildSyntheticZip({ cdName: "ok.txt", entryCount: 0xffff }), /ZIP64/);
		checkReject(
			"lfh-diff.zip",
			buildSyntheticZip({ cdName: "safe.txt", localName: "../evil.txt" }),
			/filename mismatch/,
		);
		// Forged EOCD signature embedded inside ZIP comment must not fool EOCD parser.
		const fakeEocdComment = Buffer.alloc(24);
		fakeEocdComment.writeUInt32LE(0x06054b50, 0);
		checkReject(
			"fake-eocd.zip",
			buildSyntheticZip({ cdName: "../evil.txt", comment: fakeEocdComment }),
			/path traversal/,
		);
		// Valid archive passes.
		const okPath = join(dir, "ok.zip");
		writeFileSync(okPath, buildSyntheticZip({ cdName: "Drone/Drone.exe" }));
		assert.doesNotThrow(() => assertSafeZipArchive(okPath));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("verifyMacDmgArtifact rejects symlinked Drone.app and detaches DMG on failure", () => {
	if (process.platform === "win32") return;
	const dir = mkdtempSync(join(tmpdir(), "drone-nsh-dmg-symlink-"));
	try {
		const dmgPath = join(dir, "drone-mac-arm64.dmg");
		const decoyDir = join(dir, "decoy");
		mkdirSync(decoyDir, { recursive: true });
		writeFileSync(dmgPath, "fake-dmg");
		let detached = false;
		const mockExec = (cmd, args) => {
			if (cmd === "hdiutil" && args[0] === "attach") {
				const mountPoint = args[args.indexOf("-mountpoint") + 1];
				symlinkSync(decoyDir, join(mountPoint, "Drone.app"));
			} else if (cmd === "hdiutil" && args[0] === "detach") {
				detached = true;
			}
		};
		assert.throws(
			() => verifyMacDmgArtifact(dmgPath, { execFileSync: mockExec, skipCodesign: true }),
			/missing or symlink/,
		);
		assert.equal(detached, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function createWinTarExtractMock(expectedTar, hostDir, calls) {
	return (cmd, args) => {
		calls.push({ cmd, args });
		assert.notEqual(cmd, "unzip");
		assert.equal(cmd, expectedTar);
		const appDir = join(args[args.indexOf("-C") + 1], "Drone");
		mkdirSync(join(appDir, "resources", "runtime"), { recursive: true });
		writeFileSync(join(appDir, "Drone.exe"), "fake-pe");
		writeFileSync(join(appDir, "resources", "runtime", "node.exe"), "fake-node");
		mkdirSync(join(appDir, "resources/host/harness/agents"), { recursive: true });
		mkdirSync(join(appDir, "resources/host/extension-packages/node_modules/@gyoungwe/drone-harness"), {
			recursive: true,
		});
		for (const rel of [
			"nsh-host.mjs",
			"host-manifest.json",
			"harness/agents/main.md",
			"extension-packages/node_modules/@gyoungwe/drone-harness/package.json",
		])
			writeFileSync(join(appDir, "resources/host", rel), readFileSync(join(hostDir, rel)));
	};
}

test("Windows packaging and verification explicitly invoke System32 bsdtar on win32", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nsh-win-bsdtar-"));
	try {
		const nshRepo = join(dir, "drone-nsh");
		const outDir = join(dir, "dist");
		const nodeBin = join(dir, "fake-node.exe");
		const iconPath = join(dir, "icon.png");
		mkdirSync(nshRepo, { recursive: true });
		writeFileSync(nodeBin, "fake-node-exe");
		writeFileSync(iconPath, "fake-icon");
		const { hostDir, entrySha256 } = createFakeHostDir(dir);
		const expectedTar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");

		const pkgCalls = [];
		const pkgResult = packageNshWindows(
			{ nshRepo, hostDir, version: "0.40.0", out: outDir, nodeBin, icon: iconPath },
			{
				platform: "win32",
				execFileSync: (cmd, args) => {
					pkgCalls.push({ cmd, args });
					if (cmd === "nsh") {
						const appDir = join(args[args.indexOf("--out") + 1], "Drone");
						mkdirSync(appDir, { recursive: true });
						writeFileSync(join(appDir, "Drone.exe"), "fake-pe");
					} else if (cmd === expectedTar) {
						writeFileSync(args[args.indexOf("-f") + 1], buildSyntheticZip({ cdName: "Drone/Drone.exe" }));
					}
				},
			},
		);
		assert.ok(
			pkgCalls.some((c) => c.cmd === expectedTar && c.args[0] === "-a" && c.args.includes(pkgResult.zipPath)),
			`expected packageNshWindows to invoke ${expectedTar}`,
		);

		const verifyCalls = [];
		const verified = verifyWindowsZipArtifact(pkgResult.zipPath, {
			platform: "win32",
			execFileSync: createWinTarExtractMock(expectedTar, hostDir, verifyCalls),
		});
		assert.equal(verifyCalls.length, 1);
		assert.equal(verified.host.entrySha256, entrySha256);

		// Regression: checkNshReleaseArtifacts with --platform windows must not override host OS to non-win32.
		const cliCalls = [];
		const report = checkNshReleaseArtifacts({
			dir: outDir,
			platform: "windows",
			hostPlatform: "win32",
			execFileSync: createWinTarExtractMock(expectedTar, hostDir, cliCalls),
		});
		assert.equal(report.ok, true);
		assert.equal(cliCalls.length, 1);
		assert.equal(cliCalls[0].cmd, expectedTar);
		assert.equal(report.windowsZip.host.entrySha256, entrySha256);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
