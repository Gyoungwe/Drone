#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isMainModule } from "./is-main-module.mjs";

const SHA256_RE = /^[0-9a-f]{64}$/i;
const SAFE_NAME_RE = /^[A-Za-z0-9._-]+$/;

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
		if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
			throw new Error(`Unsafe filename in SHA256SUMS: "${name}"`);
		}
		entries.set(name, match[1].toLowerCase());
	}
	if (entries.size === 0) throw new Error("SHA256SUMS contains no entries");
	return entries;
}

export function verifySha256Sums(distDir) {
	const sumsPath = join(distDir, "SHA256SUMS");
	assertRegularFile(sumsPath, "SHA256SUMS");
	const entries = parseSha256SumsText(readFileSync(sumsPath, "utf8"));
	const verified = [];
	for (const [name, expected] of entries) {
		const filePath = join(distDir, name);
		assertRegularFile(filePath, `release asset ${name}`);
		const actual = sha256FileSync(filePath);
		if (!hashesMatch(actual, expected)) {
			throw new Error(`SHA-256 mismatch for ${name}: expected ${expected}, got ${actual}`);
		}
		verified.push({ name, sha256: actual });
	}
	return verified;
}

export function verifyHostDirIntegrity(hostDir) {
	const manifestPath = join(hostDir, "host-manifest.json");
	assertRegularFile(manifestPath, "host-manifest.json");
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	if (
		manifest?.schemaVersion !== 1 ||
		typeof manifest.entry !== "string" ||
		!SAFE_NAME_RE.test(manifest.entry) ||
		typeof manifest.entrySha256 !== "string" ||
		!SHA256_RE.test(manifest.entrySha256) ||
		!manifest.agents ||
		typeof manifest.agents !== "object"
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

	return {
		entry: manifest.entry,
		entrySha256: actualEntrySha,
		agentsCount: agentEntries.length,
	};
}

export function verifyMacAppStructure(appPath, options = {}) {
	const runExec = options.execFileSync ?? execFileSync;
	const nodeBin = join(appPath, "Contents", "Resources", "runtime", "node");
	const hostDir = join(appPath, "Contents", "Resources", "host");
	assertRegularFile(nodeBin, "macOS bundled node binary");
	const host = verifyHostDirIntegrity(hostDir);
	if (!options.skipCodesign) {
		runExec("codesign", ["--verify", "--deep", "--strict", appPath], { stdio: "pipe" });
	}
	return { appPath, nodeBin, host, codesignVerified: !options.skipCodesign };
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

export function verifyWindowsZipArtifact(zipPath, options = {}) {
	const runExec = options.execFileSync ?? execFileSync;
	const platform = options.platform ?? process.platform;
	assertRegularFile(zipPath, "Windows release zip");
	const workDir = mkdtempSync(join(tmpdir(), "drone-nsh-win-check-"));
	try {
		if (platform === "win32") {
			runExec("tar", ["-xf", zipPath, "-C", workDir], { stdio: "pipe" });
		} else {
			runExec("unzip", ["-q", zipPath, "-d", workDir], { stdio: "pipe" });
		}
		const exePath = findFileRecursive(workDir, "drone.exe");
		if (!exePath) throw new Error(`Drone.exe not found inside ${zipPath}`);
		const appRoot = dirname(exePath);
		const nodeExe = join(appRoot, "resources", "runtime", "node.exe");
		const hostDir = join(appRoot, "resources", "host");
		assertRegularFile(nodeExe, "Windows bundled node.exe");
		const host = verifyHostDirIntegrity(hostDir);
		return { zipPath, exePath, nodeExe, host };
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
		if (!existsSync(appPath)) throw new Error(`Drone.app missing inside DMG ${dmgPath}`);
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
	if (!options.dir || !existsSync(distDir)) {
		throw new Error(`Missing --dir release directory: ${distDir}`);
	}
	const report = {
		ok: true,
		distDir,
		sha256Sums: [],
		macApp: null,
		macDmg: null,
		windowsZip: null,
	};

	if (existsSync(join(distDir, "SHA256SUMS")) || !options.allowMissingSums) {
		report.sha256Sums = verifySha256Sums(distDir);
	}

	const appPath = join(distDir, "Drone.app");
	if (existsSync(appPath)) {
		report.macApp = verifyMacAppStructure(appPath, options);
	}

	const dmgPath = join(distDir, "drone-mac-arm64.dmg");
	if (existsSync(dmgPath) && !options.skipDmgMount) {
		report.macDmg = verifyMacDmgArtifact(dmgPath, options);
	}

	const winZipPath = join(distDir, "drone-windows-x64.zip");
	if (existsSync(winZipPath)) {
		report.windowsZip = verifyWindowsZipArtifact(winZipPath, options);
	}

	if (!report.macApp && !report.macDmg && !report.windowsZip) {
		throw new Error(`No NSH release artifacts found in ${distDir}`);
	}
	return report;
}

function parseArgs(argv) {
	const opts = { dir: "", skipCodesign: false, skipDmgMount: false, allowMissingSums: false };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--dir") {
			opts.dir = argv[i + 1] ?? "";
			i += 1;
		} else if (arg === "--skip-codesign") {
			opts.skipCodesign = true;
		} else if (arg === "--skip-dmg-mount") {
			opts.skipDmgMount = true;
		} else if (arg === "--allow-missing-sums") {
			opts.allowMissingSums = true;
		}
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
