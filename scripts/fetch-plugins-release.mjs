/**
 * Verified npm package tarball helpers for the Plugin API release pin
 * (`scripts/plugin-api-dependency-policy.mjs`). The locked domain-plugin fetch
 * that used to live here was retired with `plugins.lock.json` (D-P6-2).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const timeoutMs = 30_000;

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function tar(bytes, args) {
	return execFileSync("tar", args, {
		input: bytes,
		encoding: "utf8",
		env: { ...process.env, TAR_OPTIONS: "" },
		timeout: timeoutMs,
		maxBuffer: 8 * 1024 * 1024,
	});
}

function archiveEntries(bytes) {
	const names = tar(bytes, ["-tzf", "-"]).split(/\r?\n/u).slice(0, -1);
	const types = tar(bytes, ["-tvzf", "-"]).split(/\r?\n/u).slice(0, -1);
	assert.equal(names.length, types.length, "invalid tar entry listing");
	const seen = new Set();
	for (const [index, name] of names.entries()) {
		const type = types[index][0];
		assert(type === "-" || type === "d", `unsafe tar entry type: ${name}`);
		const parts = (type === "d" ? name.replace(/\/$/u, "") : name).split("/");
		assert(
			parts[0] === "package" &&
				(parts.length > 1 || type === "d") &&
				parts.every((part) => part && !/[\\:"<>|?*\p{Cc}\uFFFD]|[. ]$/u.test(part)),
			`unsafe tar entry path: ${name}`,
		);
		const key = parts.join("/").normalize("NFC").toLowerCase();
		assert(!seen.has(key), `duplicate tar entry path: ${name}`);
		seen.add(key);
	}
}

export function verifyPackageTarball(bytes, { name, version }) {
	archiveEntries(bytes);
	const manifest = JSON.parse(tar(bytes, ["-xzOf", "-", "package/package.json"]));
	assert(
		manifest.name === name && manifest.version === version,
		`${name}: tarball package identity does not match ${version}`,
	);
}
