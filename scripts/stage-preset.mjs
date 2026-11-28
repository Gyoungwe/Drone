#!/usr/bin/env node
/**
 * Stage the bundled preset the desktop installs once on first run
 * (`packages/desktop/src/main/preset-installer.ts`).
 *
 *   node scripts/stage-preset.mjs <manifest.json> [--out <dir>] [--check]
 *
 * The manifest names local `npm pack` archives:
 *   { "presetId": "...", "presetVersion": "1.0.0",
 *     "packages": [{ "name": "...", "version": "...", "tarball": "path.tgz", "sha256"?: "..." }] }
 * Tarball paths are relative to the manifest. Each archive's `package/package.json`
 * must carry the declared name and version, and its SHA-256 must match when given.
 * Staging writes `<out>/preset.json` plus the archives; `--check` verifies an
 * existing output against the manifest instead and writes nothing.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { gunzipSync } from "node:zlib";
import { isMainModule } from "./is-main-module.mjs";

const defaultOut = "packages/desktop/bundled-preset";
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const stableVersion = /^\d+\.\d+\.\d+$/u;
const presetId = /^[a-z0-9][a-z0-9._-]*$/iu;

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function tarField(header, start, end) {
	return header.toString("utf8", start, end).split("\0", 1)[0] ?? "";
}

/** Read `package/package.json`, refusing what the installer refuses: links, traversal and other entry types. */
export function archiveIdentity(bytes) {
	const tar = gunzipSync(bytes, { maxOutputLength: 256 * 1024 * 1024 });
	let identity;
	for (let offset = 0; offset + 512 <= tar.length; ) {
		const header = tar.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) break;
		const checksum = header.reduce((sum, byte, index) => sum + (index < 148 || index >= 156 ? byte : 32), 0);
		assert.equal(checksum, Number.parseInt(tarField(header, 148, 156).trim(), 8), "invalid tar checksum");
		const size = Number.parseInt(tarField(header, 124, 136).trim(), 8);
		const start = offset + 512;
		assert(Number.isSafeInteger(size) && start + size <= tar.length, "truncated tar entry");
		const prefix = tarField(header, 345, 500);
		const path = (prefix ? `${prefix}/` : "") + tarField(header, 0, 100);
		const parts = path.replace(/\/$/u, "").split("/");
		assert(
			parts[0] === "package" &&
				!/[\\\0]/u.test(path) &&
				!parts.some((part) => ["", ".", ".."].includes(part)),
			`unsafe path ${path}`,
		);
		const type = header.toString("latin1", 156, 157);
		assert(["0", "\0", "5"].includes(type), `tar entry type ${JSON.stringify(type)} is not allowed: ${path}`);
		if (path === "package/package.json") identity = JSON.parse(tar.toString("utf8", start, start + size));
		offset = start + Math.ceil(size / 512) * 512;
	}
	assert(identity, "archive has no package/package.json");
	return { name: identity.name, version: identity.version };
}

export function archiveName({ name, version }) {
	return `${name.replace(/^@/u, "").replace("/", "-")}-${version}.tgz`;
}

/** Validate the manifest and every archive; returns `preset.json` and the archive bytes to write. */
export function buildPreset(manifestPath) {
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	assert(typeof manifest.presetId === "string" && presetId.test(manifest.presetId), "invalid presetId");
	assert(stableVersion.test(manifest.presetVersion ?? ""), "invalid presetVersion");
	assert(
		Array.isArray(manifest.packages) && manifest.packages.length > 0,
		"packages must be a non-empty list",
	);
	const archives = new Map();
	const packages = manifest.packages.map((entry) => {
		assert(packageName.test(entry?.name ?? ""), `invalid package name ${entry?.name}`);
		assert(stableVersion.test(entry.version ?? ""), `${entry.name}: invalid version`);
		assert(typeof entry.tarball === "string", `${entry.name}: tarball is required`);
		const bytes = readFileSync(resolve(dirname(manifestPath), entry.tarball));
		const digest = sha256(bytes);
		assert(entry.sha256 === undefined || entry.sha256 === digest, `${entry.name}: SHA-256 did not match`);
		const identity = archiveIdentity(bytes);
		assert.deepEqual(identity, { name: entry.name, version: entry.version }, `${entry.name}: identity`);
		const archive = archiveName(entry);
		assert(!archives.has(archive), `${entry.name}: duplicate package`);
		archives.set(archive, bytes);
		return { name: entry.name, version: entry.version, archive, sha256: digest };
	});
	const preset = { version: 1, presetId: manifest.presetId, presetVersion: manifest.presetVersion, packages };
	return { preset, archives };
}

export function stagePreset(manifestPath, out) {
	const { preset, archives } = buildPreset(manifestPath);
	const staging = mkdtempSync(join(dirname(resolve(out)), ".stage-preset-"));
	try {
		for (const [archive, bytes] of archives) writeFileSync(join(staging, archive), bytes);
		writeFileSync(join(staging, "preset.json"), `${JSON.stringify(preset, null, 2)}\n`);
		rmSync(out, { recursive: true, force: true });
		renameSync(staging, out);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
	return preset;
}

export function checkPreset(manifestPath, out) {
	const { preset, archives } = buildPreset(manifestPath);
	assert(existsSync(join(out, "preset.json")), `${out} has no preset.json`);
	assert.deepEqual(
		JSON.parse(readFileSync(join(out, "preset.json"), "utf8")),
		preset,
		"preset.json is stale",
	);
	assert.deepEqual(readdirSync(out).sort(), ["preset.json", ...archives.keys()].sort(), "unexpected files");
	for (const entry of preset.packages)
		assert.equal(sha256(readFileSync(join(out, entry.archive))), entry.sha256, `${entry.archive} differs`);
	return preset;
}

function parseArgs(argv) {
	const args = { check: false, out: defaultOut };
	for (let index = 0; index < argv.length; index++) {
		const value = argv[index];
		if (value === "--check") args.check = true;
		else if (value === "--out") args.out = argv[++index];
		else if (!args.manifest && !value.startsWith("--")) args.manifest = value;
		else throw new Error(`Unknown argument: ${value}`);
	}
	if (!args.manifest || !args.out)
		throw new Error("Usage: stage-preset.mjs <manifest.json> [--out <dir>] [--check]");
	return args;
}

if (isMainModule(import.meta.url)) {
	try {
		const { manifest, out, check } = parseArgs(process.argv.slice(2));
		const preset = (check ? checkPreset : stagePreset)(resolve(manifest), resolve(out));
		console.log(
			JSON.stringify({ ok: true, check, out, presetId: preset.presetId, packages: preset.packages.length }),
		);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
