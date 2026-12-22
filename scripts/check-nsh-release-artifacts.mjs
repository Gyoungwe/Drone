#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isMainModule } from "./is-main-module.mjs";

const SHA256_RE = /^[0-9a-f]{64}$/i;
const SAFE_NAME_RE = /^(?!\.\.?$)[A-Za-z0-9._-]+$/;

function sha256FileSync(filePath) {
	return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function hashesMatch(actualHex, expectedHex) {
	if (!SHA256_RE.test(actualHex) || !SHA256_RE.test(expectedHex)) return false;
	const a = Buffer.from(actualHex.toLowerCase(), "utf8");
	const b = Buffer.from(expectedHex.toLowerCase(), "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

function assertRegularFile(filePath, label) {
	if (!existsSync(filePath)) throw new Error(`Missing ${label}: ${filePath}`);
	const st = lstatSync(filePath);
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new Error(`${label} must be a non-symlink regular file: ${filePath}`);
	}
	if (st.size <= 0) throw new Error(`${label} must not be empty: ${filePath}`);
}

export function parseSha256SumsText(text) {
	const entries = new Map();
	for (const rawLine of String(text ?? "").split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line);
		if (!match) throw new Error(`Invalid SHA256SUMS line: "${line}"`);
		const name = match[2].trim();
		if (name.includes("/") || name.includes("\\") || name.includes("\0") || name === "." || name === "..") {
			throw new Error(`Unsafe filename in SHA256SUMS: "${name}"`);
		}
		if (entries.has(name)) {
			throw new Error(`Duplicate filename in SHA256SUMS: "${name}"`);
		}
		entries.set(name, match[1].toLowerCase());
	}
	if (entries.size === 0) throw new Error("SHA256SUMS contains no entries");
	return entries;
}

const PLATFORM_ASSETS = {
	macos: "drone-mac-arm64.dmg",
	windows: "drone-windows-x64.zip",
};

export function verifySha256Sums(distDir, options = {}) {
	const sumsPath = join(distDir, "SHA256SUMS");
	assertRegularFile(sumsPath, "SHA256SUMS");
	const platform = String(options.platform ?? "all")
		.trim()
		.toLowerCase();
	const allowedAbsentOtherPlatform =
		platform === "macos" ? PLATFORM_ASSETS.windows : platform === "windows" ? PLATFORM_ASSETS.macos : null;
	const entries = parseSha256SumsText(readFileSync(sumsPath, "utf8"));
	const verified = [];
	for (const [name, expected] of entries) {
		const filePath = join(distDir, name);
		if (allowedAbsentOtherPlatform && name === allowedAbsentOtherPlatform && !existsSync(filePath)) {
			continue;
		}
		assertRegularFile(filePath, `release asset ${name}`);
		const actual = sha256FileSync(filePath);
		if (!hashesMatch(actual, expected)) {
			throw new Error(`SHA-256 mismatch for ${name}: expected ${expected}, got ${actual}`);
		}
		verified.push({ name, sha256: actual });
	}
	if (verified.length === 0) {
		throw new Error(`SHA256SUMS verified zero files for platform "${platform}" in ${distDir}`);
	}
	return verified;
}

export function verifyHostDirIntegrity(hostDir) {
	if (!existsSync(hostDir)) throw new Error(`Missing host directory: ${hostDir}`);
	const dirStat = lstatSync(hostDir);
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
		throw new Error(`Host directory must be a non-symlink directory: ${hostDir}`);
	}
	const manifestPath = join(hostDir, "host-manifest.json");
	assertRegularFile(manifestPath, "host-manifest.json");
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	if (
		manifest?.schemaVersion !== 1 ||
		manifest.entry !== "nsh-host.mjs" ||
		typeof manifest.entrySha256 !== "string" ||
		!SHA256_RE.test(manifest.entrySha256) ||
		!manifest.agents ||
		typeof manifest.agents !== "object" ||
		Array.isArray(manifest.agents)
	) {
		throw new Error(`Invalid host-manifest.json schema at ${manifestPath}`);
	}

	const entryPath = join(hostDir, manifest.entry);
	assertRegularFile(entryPath, "host entry");
	const actualEntrySha = sha256FileSync(entryPath);
	if (!hashesMatch(actualEntrySha, manifest.entrySha256)) {
		throw new Error(`Host entry SHA-256 mismatch: expected ${manifest.entrySha256}, got ${actualEntrySha}`);
	}

	const agentEntries = Object.entries(manifest.agents);
	if (agentEntries.length === 0) throw new Error("host-manifest.json has no agent digests");
	for (const [name, expectedHex] of agentEntries) {
		if (!SAFE_NAME_RE.test(name)) throw new Error(`Invalid agent name in manifest: ${name}`);
		const agentPath = join(hostDir, "harness", "agents", name);
		assertRegularFile(agentPath, `harness agent ${name}`);
		const actualHex = sha256FileSync(agentPath);
		if (!hashesMatch(actualHex, String(expectedHex))) {
			throw new Error(`Harness agent SHA-256 mismatch for ${name}`);
		}
	}

	const harnessPkg = join(hostDir, "extension-packages/node_modules/@gyoungwe/drone-harness/package.json");
	assertRegularFile(harnessPkg, "bundled @gyoungwe/drone-harness package.json");
	return { entry: manifest.entry, entrySha256: actualEntrySha, agentsCount: agentEntries.length };
}

function verifyUpdaterConfigAsset(nshDir, label, requireConfig = false) {
	const assetsDir = join(nshDir, "assets");
	const cfgPath = join(assetsDir, "nsh-updater.json");
	if (!existsSync(cfgPath)) {
		if (requireConfig) throw new Error(`Missing required ${label} updater config: ${cfgPath}`);
		return false;
	}
	if (lstatSync(assetsDir).isSymbolicLink()) throw new Error(`Symlink ${label} assets dir: ${assetsDir}`);
	assertRegularFile(cfgPath, `${label} nsh-updater.json`);
	const parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
	const roots = parsed?.packages?.roots;
	const okRoots =
		Array.isArray(roots) && roots.length > 0 && roots.every((r) => typeof r === "string" && r.trim());
	if (parsed?.id !== "ai.drone.desktop" || !okRoots)
		throw new Error(`Invalid ${label} nsh-updater.json at ${cfgPath}`);
	return true;
}

export function verifyMacAppStructure(appPath, options = {}) {
	const runExec = options.execFileSync ?? execFileSync;
	const nodeBin = join(appPath, "Contents", "Resources", "runtime", "node");
	const hostDir = join(appPath, "Contents", "Resources", "host");
	assertRegularFile(nodeBin, "macOS bundled node binary");
	const host = verifyHostDirIntegrity(hostDir);
	const nshDir = join(appPath, "Contents", "Resources", "nsh");
	const hasUpdaterConfig = verifyUpdaterConfigAsset(nshDir, "macOS", Boolean(options.requireUpdaterConfig));
	if (!options.skipCodesign)
		runExec("codesign", ["--verify", "--deep", "--strict", appPath], { stdio: "pipe" });
	return { appPath, nodeBin, host, hasUpdaterConfig, codesignVerified: !options.skipCodesign };
}

function findFileRecursive(rootDir, targetLowerName) {
	for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
		const full = join(rootDir, entry.name);
		if (entry.isFile() && entry.name.toLowerCase() === targetLowerName) return full;
		if (entry.isDirectory()) {
			const nested = findFileRecursive(full, targetLowerName);
			if (nested) return nested;
		}
	}
	return null;
}

function findZipEocdOffset(buf, zipPath) {
	const minOffset = Math.max(0, buf.length - 65557);
	for (let i = buf.length - 22; i >= minOffset; i -= 1) {
		if (buf.readUInt32LE(i) === 0x06054b50 && buf.readUInt16LE(i + 20) === buf.length - (i + 22)) {
			return i;
		}
	}
	throw new Error(`Invalid zip archive (missing EOCD): ${zipPath}`);
}

function assertSafeZipEntry(buf, offset, cdOffset, zipPath) {
	if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
		throw new Error(`Corrupt zip central directory in ${zipPath}`);
	}
	const nameLen = buf.readUInt16LE(offset + 28);
	const extraLen = buf.readUInt16LE(offset + 30);
	const commentLen = buf.readUInt16LE(offset + 32);
	const entrySize = 46 + nameLen + extraLen + commentLen;
	if (offset + entrySize > buf.length) {
		throw new Error(`Truncated zip central directory entry in ${zipPath}`);
	}
	const externalAttr = buf.readUInt32LE(offset + 38);
	const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
	const unixMode = (externalAttr >>> 16) & 0o170000;
	if (unixMode === 0o120000) {
		throw new Error(`Refusing symlink entry in zip archive: "${name}"`);
	}
	if (unixMode !== 0 && unixMode !== 0o100000 && unixMode !== 0o040000) {
		throw new Error(`Refusing special file entry in zip archive: "${name}"`);
	}
	const normalized = name.replaceAll("\\", "/");
	if (
		normalized.includes("\0") ||
		normalized.startsWith("/") ||
		/^[A-Za-z]:/.test(normalized) ||
		normalized.split("/").includes("..")
	) {
		throw new Error(`Unsafe zip entry path traversal detected: "${name}"`);
	}
	const localOffset = buf.readUInt32LE(offset + 42);
	if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== 0x04034b50) {
		throw new Error(`Corrupt zip local file header for "${name}" in ${zipPath}`);
	}
	const localNameLen = buf.readUInt16LE(localOffset + 26);
	if (localOffset + 30 + localNameLen > cdOffset) {
		throw new Error(`Truncated zip local file header for "${name}" in ${zipPath}`);
	}
	const localName = buf.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString("utf8");
	if (localName !== name) {
		throw new Error(`Zip local/central filename mismatch: "${localName}" !== "${name}"`);
	}
	return entrySize;
}

export function assertSafeZipArchive(zipPath) {
	const buf = readFileSync(zipPath);
	const eocdOffset = findZipEocdOffset(buf, zipPath);
	const diskNum = buf.readUInt16LE(eocdOffset + 4);
	const cdDisk = buf.readUInt16LE(eocdOffset + 6);
	const diskEntries = buf.readUInt16LE(eocdOffset + 8);
	const entryCount = buf.readUInt16LE(eocdOffset + 10);
	const cdSize = buf.readUInt32LE(eocdOffset + 12);
	const cdOffset = buf.readUInt32LE(eocdOffset + 16);
	if (entryCount === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
		throw new Error(`ZIP64 archive requires explicit ZIP64 validation: ${zipPath}`);
	}
	if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== entryCount || entryCount === 0) {
		throw new Error(`Unsupported or empty zip archive structure: ${zipPath}`);
	}
	if (cdOffset + cdSize > eocdOffset) {
		throw new Error(`Corrupt zip central directory bounds in ${zipPath}`);
	}
	let offset = cdOffset;
	for (let i = 0; i < entryCount; i += 1) {
		offset += assertSafeZipEntry(buf, offset, cdOffset, zipPath);
	}
	if (offset !== cdOffset + cdSize) {
		throw new Error(`Zip central directory size mismatch in ${zipPath}`);
	}
}

export function verifyWindowsZipArtifact(zipPath, options = {}) {
	const runExec = options.execFileSync ?? execFileSync;
	const isHostOs =
		options.platform === "win32" || options.platform === "darwin" || options.platform === "linux";
	const hostPlatform = options.hostPlatform ?? (isHostOs ? options.platform : process.platform);
	assertRegularFile(zipPath, "Windows release zip");
	assertSafeZipArchive(zipPath);
	const workDir = mkdtempSync(join(tmpdir(), "drone-nsh-win-check-"));
	try {
		const winTar = join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
		if (hostPlatform === "win32") runExec(winTar, ["-xf", zipPath, "-C", workDir], { stdio: "pipe" });
		else runExec("unzip", ["-q", zipPath, "-d", workDir], { stdio: "pipe" });
		const exePath = findFileRecursive(workDir, "drone.exe");
		if (!exePath) throw new Error(`Drone.exe not found inside ${zipPath}`);
		const realRoot = realpathSync(workDir);
		const realExe = realpathSync(exePath);
		const relExe = relative(realRoot, realExe);
		if (!relExe || isAbsolute(relExe) || relExe.startsWith("..") || relExe.includes("\0")) {
			throw new Error(`Extracted Drone.exe escaped temporary directory: ${zipPath}`);
		}
		const appRoot = dirname(realExe);
		const nodeExe = join(appRoot, "resources", "runtime", "node.exe");
		const hostDir = join(appRoot, "resources", "host");
		assertRegularFile(nodeExe, "Windows bundled node.exe");
		const host = verifyHostDirIntegrity(hostDir);
		const hasUpdaterConfig = verifyUpdaterConfigAsset(
			join(appRoot, "nsh"),
			"Windows",
			Boolean(options.requireUpdaterConfig),
		);
		return { zipPath, exePath: realExe, nodeExe, host, hasUpdaterConfig };
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
}

export function verifyMacDmgArtifact(dmgPath, options = {}) {
	const runExec = options.execFileSync ?? execFileSync;
	assertRegularFile(dmgPath, "macOS release dmg");
	const mountDir = mkdtempSync(join(tmpdir(), "drone-nsh-dmg-mnt-"));
	mkdirSync(mountDir, { recursive: true });
	let attached = false;
	try {
		runExec("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mountDir, dmgPath], {
			stdio: "pipe",
		});
		attached = true;
		const appPath = join(mountDir, "Drone.app");
		if (!existsSync(appPath) || lstatSync(appPath).isSymbolicLink() || !lstatSync(appPath).isDirectory()) {
			throw new Error(`Drone.app missing or symlink inside DMG ${dmgPath}`);
		}
		return verifyMacAppStructure(appPath, options);
	} finally {
		if (attached) {
			try {
				runExec("hdiutil", ["detach", mountDir, "-force"], { stdio: "pipe" });
			} catch {
				// Best-effort detach during cleanup.
			}
		}
		rmSync(mountDir, { recursive: true, force: true });
	}
}

export function checkNshReleaseArtifacts(options = {}) {
	const distDir = resolve(options.dir ?? "");
	const platform = String(options.platform ?? "all")
		.trim()
		.toLowerCase();
	if (!["all", "macos", "windows"].includes(platform)) {
		throw new Error(`Unsupported --platform value: "${options.platform}" (expected macos, windows, or all)`);
	}
	if (!options.dir || !existsSync(distDir)) {
		throw new Error(`Missing --dir/--dist release directory: ${distDir}`);
	}
	const report = { ok: true, distDir, sha256Sums: [], macApp: null, macDmg: null, windowsZip: null };

	if (existsSync(join(distDir, "SHA256SUMS")) || !options.allowMissingSums) {
		report.sha256Sums = verifySha256Sums(distDir, { platform });
	}

	const verifiedNames = new Set(report.sha256Sums.map((entry) => entry.name));
	const requireCovered = (assetName) => {
		if (report.sha256Sums.length > 0 && !verifiedNames.has(assetName)) {
			throw new Error(`SHA256SUMS does not cover present release artifact: ${assetName}`);
		}
	};

	const appPath = join(distDir, "Drone.app");
	if (existsSync(appPath)) report.macApp = verifyMacAppStructure(appPath, options);
	const dmgPath = join(distDir, "drone-mac-arm64.dmg");
	if (existsSync(dmgPath)) {
		requireCovered("drone-mac-arm64.dmg");
		if (!options.skipDmgMount) report.macDmg = verifyMacDmgArtifact(dmgPath, options);
	} else if (platform === "macos") throw new Error(`Missing required macOS release artifact: ${dmgPath}`);
	const winZipPath = join(distDir, "drone-windows-x64.zip");
	if (existsSync(winZipPath)) {
		requireCovered("drone-windows-x64.zip");
		report.windowsZip = verifyWindowsZipArtifact(winZipPath, options);
	} else if (platform === "windows")
		throw new Error(`Missing required Windows release artifact: ${winZipPath}`);
	if (!report.macApp && !report.macDmg && !report.windowsZip)
		throw new Error(`No NSH release artifacts found in ${distDir}`);
	return report;
}

function parseArgs(argv) {
	const opts = {
		dir: "",
		platform: "all",
		skipCodesign: false,
		skipDmgMount: false,
		allowMissingSums: false,
		requireUpdaterConfig: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--dir" || arg === "--dist") opts.dir = argv[++i] ?? "";
		else if (arg === "--platform") opts.platform = argv[++i] ?? "all";
		else if (arg === "--skip-codesign") opts.skipCodesign = true;
		else if (arg === "--skip-dmg-mount") opts.skipDmgMount = true;
		else if (arg === "--allow-missing-sums") opts.allowMissingSums = true;
		else if (arg === "--require-updater-config") opts.requireUpdaterConfig = true;
	}
	return opts;
}

if (isMainModule(import.meta.url)) {
	try {
		const result = checkNshReleaseArtifacts(parseArgs(process.argv.slice(2)));
		console.log(JSON.stringify(result, null, 2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}
