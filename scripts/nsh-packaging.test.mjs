import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildNshHostBundle } from "./build-nsh-host-bundle.mjs";
import {
	assertSafeZipArchive,
	checkNshReleaseArtifacts,
	verifyHostDirIntegrity,
	verifyMacAppStructure,
	verifySha256Sums,
} from "./check-nsh-release-artifacts.mjs";
import { packageNshMacos } from "./package-nsh-macos.mjs";
import { packageNshWindows } from "./package-nsh-windows.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function createFakeHostDir(root) {
	const hostDir = join(root, "host");
	const agentsDir = join(hostDir, "harness", "agents");
	mkdirSync(agentsDir, { recursive: true });
	const entryBytes = Buffer.from("console.log('nsh-host');\n");
	const agentBytes = Buffer.from("# main agent\n");
	writeFileSync(join(hostDir, "nsh-host.mjs"), entryBytes);
	writeFileSync(join(agentsDir, "main.md"), agentBytes);
	const entrySha256 = sha256(entryBytes);
	writeFileSync(
		join(hostDir, "host-manifest.json"),
		JSON.stringify(
			{
				schemaVersion: 1,
				entry: "nsh-host.mjs",
				entrySha256,
				agents: { "main.md": sha256(agentBytes) },
				builtAt: "2026-12-14T00:00:00.000Z",
			},
			null,
			2,
		),
	);
	return { hostDir, entrySha256 };
}

test("buildNshHostBundle produces standalone host bundle and passes --self-check", async () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nsh-bundle-test-"));
	try {
		const outDir = join(dir, "host");
		const result = await buildNshHostBundle({
			out: outDir,
			allowUnstagedExtensions: true,
		});
		assert.match(result.entrySha256, /^[0-9a-f]{64}$/);
		assert.equal(result.selfCheck.ok, true);
		assert.equal(result.selfCheck.mode, "packaged");
		assert.equal(result.selfCheck.agentsVerified, 5);
		assert.ok(existsSync(join(outDir, "nsh-host.mjs")));
		assert.ok(existsSync(join(outDir, "host-manifest.json")));

		const verified = verifyHostDirIntegrity(outDir);
		assert.equal(verified.entrySha256, result.entrySha256);
		assert.equal(verified.agentsCount, 5);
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
			calls.push({ cmd, args, envSha: opts?.env?.DRONE_NSH_HOST_SHA256 });
			if (cmd === "nsh") {
				const outIdx = args.indexOf("--out");
				const appDir = join(args[outIdx + 1], "Drone.app", "Contents", "MacOS");
				mkdirSync(appDir, { recursive: true });
				writeFileSync(join(appDir, "Drone"), "fake-macho");
			} else if (cmd === "hdiutil") {
				const dmgOut = args[args.length - 1];
				writeFileSync(dmgOut, "fake-dmg-bytes");
			}
		};

		const result = packageNshMacos(
			{ nshRepo, hostDir, version: "0.39.5", out: outDir, nodeBin, icon: iconPath },
			{ execFileSync: mockExec },
		);

		assert.equal(calls[0].cmd, "nsh");
		assert.equal(calls[0].envSha, entrySha256);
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

		const report = checkNshReleaseArtifacts({ dir: outDir });
		assert.equal(report.ok, true);
		assert.equal(report.windowsZip.host.entrySha256, entrySha256);

		// Tamper with SHA256SUMS and confirm strict rejection.
		const sumsPath = join(outDir, "SHA256SUMS");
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

test("assertSafeZipArchive rejects path traversal entries before extraction", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nsh-zipslip-test-"));
	try {
		const evilName = Buffer.from("../evil.txt", "utf8");
		const cd = Buffer.alloc(46 + evilName.length);
		cd.writeUInt32LE(0x02014b50, 0);
		cd.writeUInt16LE(evilName.length, 28);
		evilName.copy(cd, 46);
		const eocd = Buffer.alloc(22);
		eocd.writeUInt32LE(0x06054b50, 0);
		eocd.writeUInt16LE(1, 8);
		eocd.writeUInt16LE(1, 10);
		eocd.writeUInt32LE(cd.length, 12);
		eocd.writeUInt32LE(0, 16);
		const zipPath = join(dir, "evil.zip");
		writeFileSync(zipPath, Buffer.concat([cd, eocd]));
		assert.throws(() => assertSafeZipArchive(zipPath), /path traversal/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
