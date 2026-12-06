import { open } from "node:fs/promises";

const FORBIDDEN_PREFIXES = [
	"plugin-runtime/",
	"extension-packages/",
	"pi-packages/",
	"bundled-preset/",
	"src/",
	"resources/",
];

const FOREIGN_PI_TUI_NATIVE = {
	mac: ["linux", "win32"],
	windows: ["darwin", "linux"],
	linux: ["darwin", "win32"],
};

function collectPaths(node, prefix, out) {
	if (!node || typeof node !== "object" || !node.files) return;
	for (const [name, child] of Object.entries(node.files)) {
		const next = prefix ? `${prefix}/${name}` : name;
		if (child && typeof child === "object" && child.files) collectPaths(child, next, out);
		else out.push(next);
	}
}

async function readExact(fh, length, position, asarPath) {
	const buf = Buffer.alloc(length);
	let offset = 0;
	while (offset < length) {
		const { bytesRead } = await fh.read(buf, offset, length - offset, position + offset);
		if (bytesRead === 0) throw new Error(`truncated ASAR header: ${asarPath}`);
		offset += bytesRead;
	}
	return buf;
}

/** Read the JSON header of an Electron ASAR archive and return all relative file paths. */
export async function listAsarFiles(asarPath) {
	const fh = await open(asarPath, "r");
	try {
		const preamble = await readExact(fh, 16, 0, asarPath);
		const jsonLen = preamble.readUInt32LE(12);
		const headerBuf = await readExact(fh, jsonLen, 16, asarPath);
		const header = JSON.parse(headerBuf.toString("utf8"));
		const files = [];
		collectPaths(header, "", files);
		return files;
	} finally {
		await fh.close();
	}
}

/** Return forbidden entries inside `app.asar` (leaked extraResources/src/sourcemaps/declarations/foreign native). */
export function findForbiddenAsarEntries(entries, platform) {
	const foreignNative = platform ? (FOREIGN_PI_TUI_NATIVE[platform] ?? []) : [];
	const violations = [];
	for (const entry of entries) {
		const normalized = entry.replace(/^\/+/u, "");
		const hasForbiddenPrefix = FORBIDDEN_PREFIXES.some((prefix) => normalized.startsWith(prefix));
		const hasForbiddenSuffix = normalized.endsWith(".map") || /\.d\.[cm]?ts$/u.test(normalized);
		const hasForeignNative = foreignNative.some((os) =>
			normalized.includes(`node_modules/@earendil-works/pi-tui/native/${os}/`),
		);
		if (hasForbiddenPrefix || hasForbiddenSuffix || hasForeignNative) {
			violations.push(normalized);
		}
	}
	return violations;
}

/** Verify `app.asar` does not leak excluded dirs, sourcemaps, declaration files, or foreign native binaries. */
export async function checkAsarHygiene(asarPath, source, addCheck, platform) {
	const entries = await listAsarFiles(asarPath);
	const violations = findForbiddenAsarEntries(entries, platform);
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
		"app.asar contains no leaked dirs, *.map, *.d.{ts,mts,cts}, or foreign pi-tui native binaries",
		{
			source,
			fileCount: entries.length,
		},
	);
}
