import { open } from "node:fs/promises";

const FORBIDDEN_PREFIXES = ["plugin-runtime/", "extension-packages/", "src/"];

function collectPaths(node, prefix, out) {
	if (!node || typeof node !== "object" || !node.files) return;
	for (const [name, child] of Object.entries(node.files)) {
		const next = prefix ? `${prefix}/${name}` : name;
		if (child && typeof child === "object" && child.files) collectPaths(child, next, out);
		else out.push(next);
	}
}

/** Read the JSON header of an Electron ASAR archive and return all relative file paths. */
export async function listAsarFiles(asarPath) {
	const fh = await open(asarPath, "r");
	try {
		const preamble = Buffer.alloc(16);
		const { bytesRead } = await fh.read(preamble, 0, 16, 0);
		if (bytesRead < 16) throw new Error(`truncated ASAR header: ${asarPath}`);
		const jsonLen = preamble.readUInt32LE(12);
		const headerBuf = Buffer.alloc(jsonLen);
		await fh.read(headerBuf, 0, jsonLen, 16);
		const header = JSON.parse(headerBuf.toString("utf8"));
		const files = [];
		collectPaths(header, "", files);
		return files;
	} finally {
		await fh.close();
	}
}

/** Return forbidden entries inside `app.asar` (leaked extraResources/src/sourcemaps). */
export function findForbiddenAsarEntries(entries) {
	const violations = [];
	for (const entry of entries) {
		const normalized = entry.replace(/^\/+/u, "");
		if (FORBIDDEN_PREFIXES.some((prefix) => normalized.startsWith(prefix)) || normalized.endsWith(".map")) {
			violations.push(normalized);
		}
	}
	return violations;
}

/** Verify `app.asar` does not leak `plugin-runtime/`, `extension-packages/`, `src/`, or `*.map`. */
export async function checkAsarHygiene(asarPath, source, addCheck) {
	const entries = await listAsarFiles(asarPath);
	const violations = findForbiddenAsarEntries(entries);
	if (violations.length > 0) {
		addCheck(
			"app-asar-hygiene",
			"FAIL",
			`forbidden entries found in app.asar (${violations.length}) in ${source}: ${violations.slice(0, 5).join(", ")}`,
			{ source, count: violations.length, sample: violations.slice(0, 10) },
		);
		return;
	}
	addCheck(
		"app-asar-hygiene",
		"PASS",
		"app.asar contains no plugin-runtime/, extension-packages/, src/, or *.map",
		{
			source,
			fileCount: entries.length,
		},
	);
}
