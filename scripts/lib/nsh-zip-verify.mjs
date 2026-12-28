import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REQUIRED_MAC_USAGE_KEYS = ["NSAccessibilityUsageDescription", "NSScreenCaptureUsageDescription"];

function readPlistStringValue(plistPath, key, runExec) {
	if (process.platform === "darwin" && existsSync("/usr/libexec/PlistBuddy")) {
		try {
			const out = runExec("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, plistPath], {
				encoding: "utf8",
				stdio: "pipe",
			});
			return String(out ?? "").trim();
		} catch {
			return "";
		}
	}
	const xml = readFileSync(plistPath, "utf8");
	const re = new RegExp(`<key>${key}</key>\\s*<string>([\\s\\S]*?)</string>`, "u");
	return re.exec(xml)?.[1]?.trim() ?? "";
}

export function verifyMacAgentDesktopAndPlist(appPath, runExec, assertRegularFile) {
	const binPath = join(appPath, "Contents", "Resources", "bin", "agent-desktop");
	assertRegularFile(binPath, "macOS bundled agent-desktop binary");
	if (process.platform !== "win32") {
		try {
			accessSync(binPath, constants.X_OK);
		} catch {
			throw new Error(`macOS bundled agent-desktop binary is not executable: ${binPath}`);
		}
	}
	const plistPath = join(appPath, "Contents", "Info.plist");
	assertRegularFile(plistPath, "macOS Info.plist");
	for (const key of REQUIRED_MAC_USAGE_KEYS) {
		if (!readPlistStringValue(plistPath, key, runExec)) {
			throw new Error(`macOS Info.plist missing required non-empty ${key}: ${plistPath}`);
		}
	}
	return binPath;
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
