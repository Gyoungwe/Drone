import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
	checkNshReleaseArtifacts,
	verifyMacAppStructure,
	verifyWindowsZipArtifact,
} from "./check-nsh-release-artifacts.mjs";
import {
	AGENT_DESKTOP_MANIFEST,
	AGENT_DESKTOP_VERSION,
	assertAllowedDownloadUrl,
	fetchAgentDesktopBinary,
} from "./fetch-agent-desktop-binary.mjs";
import { REPO_ROOT } from "./lib/script-utils.mjs";
import { ensureMacUsageDescriptions, MAC_USAGE_DESCRIPTIONS, packageNshMacos } from "./package-nsh-macos.mjs";
import { packageNshWindows } from "./package-nsh-windows.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function buildTarGz(entries) {
	const blocks = [];
	for (const entry of entries) {
		const content = entry.content ?? Buffer.alloc(0);
		const header = Buffer.alloc(512, 0);
		header.write(entry.name, 0, Math.min(100, entry.name.length), "utf8");
		header.write("0000755\0", 100, 8, "ascii");
		header.write("0000000\0", 108, 8, "ascii");
		header.write("0000000\0", 116, 8, "ascii");
		header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
		header.write("00000000000\0", 136, 12, "ascii");
		header.fill(0x20, 148, 156);
		header[156] = (entry.typeflag ?? "0").charCodeAt(0);
		header.write("ustar\0", 257, 6, "ascii");
		header.write("00", 263, 2, "ascii");
		let sum = 0;
		for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
		header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
		blocks.push(header);
		if (content.length > 0) {
			blocks.push(content);
			const rem = content.length % 512;
			if (rem > 0) blocks.push(Buffer.alloc(512 - rem, 0));
		}
	}
	blocks.push(Buffer.alloc(1024, 0));
	return gzipSync(Buffer.concat(blocks));
}

function createFakeHostDir(root) {
	const hostDir = join(root, "host");
	mkdirSync(join(hostDir, "harness", "agents"), { recursive: true });
	mkdirSync(join(hostDir, "extension-packages/node_modules/@gyoungwe/drone-harness"), { recursive: true });
	const entryBytes = Buffer.from("export const ok = true;\n");
	const agentBytes = Buffer.from("# agent\n");
	writeFileSync(join(hostDir, "nsh-host.mjs"), entryBytes);
	writeFileSync(join(hostDir, "harness", "agents", "main.md"), agentBytes);
	writeFileSync(
		join(hostDir, "extension-packages/node_modules/@gyoungwe/drone-harness/package.json"),
		'{"name":"@gyoungwe/drone-harness","version":"0.1.0"}',
	);
	writeFileSync(
		join(hostDir, "host-manifest.json"),
		JSON.stringify({
			schemaVersion: 1,
			entry: "nsh-host.mjs",
			entrySha256: sha256(entryBytes),
			agents: { "main.md": sha256(agentBytes) },
		}),
	);
	return hostDir;
}

test("fetch-agent-desktop-binary manifest matches backend agent-desktop-manifest.ts SSoT 100% including exact byte sizes", () => {
	const tsSource = readFileSync(
		join(REPO_ROOT, "packages", "backend", "src", "mcp", "agent-desktop-manifest.ts"),
		"utf8",
	);
	const expectedSizes = {
		"darwin/arm64": 2_556_171,
		"darwin/x64": 2_703_959,
		"win32/x64": 2_068_172,
		"win32/arm64": 1_998_095,
	};
	assert.ok(tsSource.includes(`AGENT_DESKTOP_VERSION = "${AGENT_DESKTOP_VERSION}"`));
	for (const [key, spec] of Object.entries(AGENT_DESKTOP_MANIFEST)) {
		assert.equal(spec.sizeBytes, expectedSizes[key], `Unexpected sizeBytes for ${key}`);
		const underscored = String(spec.sizeBytes).replace(/\B(?=(\d{3})+(?!\d))/g, "_");
		assert.ok(tsSource.includes(`"${key}"`), `Missing target ${key} in TS manifest`);
		assert.ok(tsSource.includes(spec.archiveName), `Missing archiveName ${spec.archiveName}`);
		assert.ok(tsSource.includes(spec.sha256), `Missing sha256 ${spec.sha256}`);
		assert.ok(
			tsSource.includes(underscored),
			`Missing exact sizeBytes ${underscored} for ${key} in TS manifest`,
		);
		assert.equal(spec.binaryName, spec.platform === "win32" ? "agent-desktop.exe" : "agent-desktop");
	}
});

test("fetchAgentDesktopBinary rejects tampered SHA-256 with zero residue and extracts valid tar.gz with 0755", async () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-fetch-ad-"));
	const payload = Buffer.from("#!/bin/sh\necho 1.4.1\n");
	const validArchive = buildTarGz([{ name: "agent-desktop", content: payload }]);
	const expectedSha = sha256(validArchive);
	const tampered = Buffer.from(validArchive);
	tampered[tampered.length - 1] ^= 0x01;
	let serveTampered = true;

	const server = createServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/gzip" });
		res.end(serveTampered ? tampered : validArchive);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${server.address().port}`;
	const url = `${origin}/archive.tar.gz`;
	const cacheDir = join(dir, "cache");
	const outPath = join(dir, "bin", "agent-desktop");
	try {
		await assert.rejects(
			fetchAgentDesktopBinary({
				platform: "darwin",
				arch: "arm64",
				cacheDir,
				out: outPath,
				urlOverride: url,
				allowLoopbackOrigin: origin,
				expectedSha256Override: expectedSha,
			}),
			/SHA-256 mismatch/,
		);
		assert.equal(existsSync(outPath), false);
		assert.equal(existsSync(cacheDir), false);

		serveTampered = false;
		const okRes = await fetchAgentDesktopBinary({
			platform: "darwin",
			arch: "arm64",
			cacheDir,
			out: outPath,
			urlOverride: url,
			allowLoopbackOrigin: origin,
			expectedSha256Override: expectedSha,
		});
		assert.equal(okRes.outPath, outPath);
		assert.ok(readFileSync(outPath).equals(payload));
		if (process.platform !== "win32") assert.equal(statSync(outPath).mode & 0o777, 0o755);
	} finally {
		server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fetchAgentDesktopBinary enforces HTTPS allowlist per redirect hop, max 5 redirects, and streaming size cap", async () => {
	assert.throws(() => assertAllowedDownloadUrl("http://github.com/a/b"), /HTTPS/);
	assert.throws(() => assertAllowedDownloadUrl("https://evil.example.com/a.tar.gz"), /not allowlisted/);
	assert.ok(assertAllowedDownloadUrl("https://objects.githubusercontent.com/file.tar.gz"));

	const dir = mkdtempSync(join(tmpdir(), "drone-fetch-sec-"));
	try {
		await assert.rejects(
			fetchAgentDesktopBinary({
				platform: "darwin",
				arch: "arm64",
				out: join(dir, "ad"),
				fetchImpl: async () =>
					new Response(null, { status: 302, headers: { location: "https://evil.example.com/pwn.tar.gz" } }),
			}),
			/not allowlisted/,
		);

		let hops = 0;
		await assert.rejects(
			fetchAgentDesktopBinary({
				platform: "darwin",
				arch: "arm64",
				out: join(dir, "ad"),
				fetchImpl: async () => {
					hops += 1;
					return new Response(null, {
						status: 302,
						headers: { location: `https://github.com/hop/${hops}` },
					});
				},
			}),
			/Exceeded maximum 5 redirects/,
		);

		const bigStream = new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array(600));
				controller.enqueue(new Uint8Array(600));
				controller.close();
			},
		});
		await assert.rejects(
			fetchAgentDesktopBinary({
				platform: "darwin",
				arch: "arm64",
				out: join(dir, "ad"),
				maxArchiveBytes: 1024,
				fetchImpl: async () => new Response(bigStream, { status: 200 }),
			}),
			/exceeds 1024 byte limit/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function applyMockPlistBuddy(args) {
	const [, expr = "", plistPath = ""] = args;
	const escapeXml = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
	const xml = readFileSync(plistPath, "utf8");
	const setMatch = /^Set :([^ ]+) ([\s\S]*)$/u.exec(expr);
	if (setMatch) {
		const [, key, value] = setMatch;
		const keyRe = new RegExp(`(<key>${key}</key>\\s*<string>)[\\s\\S]*?(</string>)`, "u");
		if (!keyRe.test(xml)) throw new Error(`Set: Entry, ":${key}", Does Not Exist`);
		writeFileSync(plistPath, xml.replace(keyRe, `$1${escapeXml(value)}$2`), "utf8");
		return;
	}
	const addMatch = /^Add :([^ ]+) string ([\s\S]*)$/u.exec(expr);
	if (addMatch) {
		const [, key, value] = addMatch;
		const entry = `<key>${key}</key><string>${escapeXml(value)}</string>`;
		writeFileSync(plistPath, xml.replace("</dict>", `${entry}</dict>`), "utf8");
	}
}

test("packageNshMacos bundles agent-desktop + Info.plist usage descriptions before deep codesign and checker enforces them", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-mac-ad-"));
	try {
		const nshRepo = join(dir, "drone-nsh");
		const outDir = join(dir, "dist");
		const nodeBin = join(dir, "node");
		const adBin = join(dir, "agent-desktop");
		const icon = join(dir, "icon.png");
		mkdirSync(nshRepo, { recursive: true });
		writeFileSync(nodeBin, "#!/bin/sh\n");
		writeFileSync(adBin, "#!/bin/sh\necho 1.4.1\n");
		writeFileSync(icon, "png");
		const hostDir = createFakeHostDir(dir);
		const minimalPlist = '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict></dict></plist>\n';

		const calls = [];
		const mockExec = (cmd, args, opts) => {
			calls.push({ cmd, args });
			if (cmd === "nsh") {
				const appContents = join(args[args.indexOf("--out") + 1], "Drone.app", "Contents");
				mkdirSync(join(appContents, "MacOS"), { recursive: true });
				writeFileSync(join(appContents, "MacOS", "Drone"), "macho");
				writeFileSync(join(appContents, "Info.plist"), minimalPlist, "utf8");
				return;
			}
			if (cmd === "/usr/libexec/PlistBuddy") {
				return process.platform === "darwin" ? execFileSync(cmd, args, opts) : applyMockPlistBuddy(args);
			}
		};

		const result = packageNshMacos(
			{
				nshRepo,
				hostDir,
				version: "0.45.2",
				out: outDir,
				nodeBin,
				icon,
				agentDesktopBin: adBin,
				skipDmg: true,
			},
			{ execFileSync: mockExec, symlinkSync: process.platform === "win32" ? () => undefined : symlinkSync },
		);

		const plistCallIdx = calls.findIndex((c) => c.cmd === "/usr/libexec/PlistBuddy");
		const deepSignIdx = calls.findIndex((c) => c.cmd === "codesign" && c.args.includes("--deep"));
		assert.ok(
			plistCallIdx >= 0 && deepSignIdx > plistCallIdx,
			"Info.plist must be patched before --deep codesign",
		);
		assert.ok(existsSync(join(result.appPath, "Contents", "Resources", "bin", "agent-desktop")));

		const okCheck = verifyMacAppStructure(result.appPath, { skipCodesign: true, requireAgentDesktop: true });
		assert.ok(okCheck.agentDesktopBin?.endsWith("agent-desktop"));

		// Fail-closed: removing Info.plist usage descriptions must fail --require-agent-desktop.
		writeFileSync(join(result.appPath, "Contents", "Info.plist"), minimalPlist, "utf8");
		assert.throws(
			() => verifyMacAppStructure(result.appPath, { skipCodesign: true, requireAgentDesktop: true }),
			/NSAccessibilityUsageDescription/,
		);
		ensureMacUsageDescriptions(result.appPath, mockExec);
		assert.ok(MAC_USAGE_DESCRIPTIONS.NSAccessibilityUsageDescription.length > 0);
		assert.ok(MAC_USAGE_DESCRIPTIONS.NSScreenCaptureUsageDescription.length > 0);

		// Fail-closed: missing Info.plist must throw in ensureMacUsageDescriptions.
		rmSync(join(result.appPath, "Contents", "Info.plist"));
		assert.throws(() => ensureMacUsageDescriptions(result.appPath, mockExec), /Missing macOS Info\.plist/);

		// Fail-closed: removing bin/agent-desktop must fail --require-agent-desktop.
		rmSync(join(result.appPath, "Contents", "Resources", "bin", "agent-desktop"));
		assert.throws(
			() => verifyMacAppStructure(result.appPath, { skipCodesign: true, requireAgentDesktop: true }),
			/Missing macOS bundled agent-desktop binary/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("packageNshWindows bundles agent-desktop.exe and checker enforces --require-agent-desktop", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-win-ad-"));
	try {
		const nshRepo = join(dir, "drone-nsh");
		const outWithout = join(dir, "dist-without");
		const outWith = join(dir, "dist-with");
		const nodeBin = join(dir, "node.exe");
		const adBin = join(dir, "agent-desktop.exe");
		const icon = join(dir, "icon.png");
		mkdirSync(nshRepo, { recursive: true });
		writeFileSync(nodeBin, "pe-node");
		writeFileSync(adBin, "pe-ad");
		writeFileSync(icon, "png");
		const hostDir = createFakeHostDir(dir);

		const mockExec = (cmd, args, opts) => {
			if (cmd === "nsh") {
				const appDir = join(args[args.indexOf("--out") + 1], "Drone");
				mkdirSync(appDir, { recursive: true });
				writeFileSync(join(appDir, "Drone.exe"), "pe");
				return;
			}
			execFileSync(cmd, args, opts);
		};

		const withoutRes = packageNshWindows(
			{ nshRepo, hostDir, version: "0.45.2", out: outWithout, nodeBin, icon },
			{ execFileSync: mockExec },
		);
		assert.throws(
			() => verifyWindowsZipArtifact(withoutRes.zipPath, { requireAgentDesktop: true }),
			/Missing Windows bundled agent-desktop\.exe/,
		);

		const withRes = packageNshWindows(
			{ nshRepo, hostDir, version: "0.45.2", out: outWith, nodeBin, icon, agentDesktopBin: adBin },
			{ execFileSync: mockExec },
		);
		const report = checkNshReleaseArtifacts({ dir: outWith, platform: "windows", requireAgentDesktop: true });
		assert.equal(report.ok, true);
		assert.ok(report.windowsZip.agentDesktopExe.endsWith("agent-desktop.exe"));
		assert.ok(existsSync(withRes.zipPath));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
