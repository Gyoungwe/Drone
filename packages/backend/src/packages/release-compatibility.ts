import { gunzipSync } from "node:zlib";

const EXPANDED_LIMIT = 256 * 1024 * 1024;
const PACKAGE_JSON = "package/package.json";
const PLUGIN_MANIFEST = "package/plugin.manifest.json";

/** The two manifests a first-party archive is judged by; each may appear at most once. */
export type ArchiveManifests = { packageJson?: unknown; pluginManifest?: unknown };

function tarField(header: Buffer, start: number, end: number): string {
	return header.toString("utf8", start, end).split("\0", 1)[0] ?? "";
}

/** Read `package.json` and `plugin.manifest.json` from an npm pack archive; malformed archives throw. */
export function archiveManifests(bytes: Buffer): ArchiveManifests {
	const tar = gunzipSync(bytes, { maxOutputLength: EXPANDED_LIMIT });
	const found = new Map<string, unknown>();
	for (let offset = 0; offset + 512 <= tar.length; ) {
		const header = tar.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) break;
		const checksum = header.reduce((sum, byte, index) => sum + (index < 148 || index >= 156 ? byte : 32), 0);
		if (checksum !== Number.parseInt(tarField(header, 148, 156).trim(), 8))
			throw new Error("Invalid release archive header checksum");
		const sizeField = tarField(header, 124, 136).trim();
		if (!/^[0-7]+$/u.test(sizeField)) throw new Error("Invalid release archive header");
		const size = Number.parseInt(sizeField, 8);
		const start = offset + 512;
		const end = start + size;
		if (end > tar.length) throw new Error("Truncated release archive entry");
		const name = tarField(header, 0, 100);
		if ((name === PACKAGE_JSON || name === PLUGIN_MANIFEST) && !tarField(header, 345, 500)) {
			if (found.has(name) || (header[156] !== 0 && header[156] !== 48))
				throw new Error("Ambiguous release archive manifest");
			found.set(name, JSON.parse(tar.toString("utf8", start, end)));
		}
		offset = start + Math.ceil(size / 512) * 512;
	}
	return { packageJson: found.get(PACKAGE_JSON), pluginManifest: found.get(PLUGIN_MANIFEST) };
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

const RETIRED_PLUGIN_API = "@gyoungwe/plugin-api";

/**
 * Why this Drone cannot run an archive. Drone runs pure Pi extensions only: a release that
 * still depends on the retired plugin API needs the managed runtime this Drone no longer has.
 */
export function hostIncompatibility({ packageJson }: ArchiveManifests): string | undefined {
	return record(record(packageJson)?.dependencies)?.[RETIRED_PLUGIN_API] !== undefined
		? `depends on the retired ${RETIRED_PLUGIN_API}`
		: undefined;
}

export type Refusal = { version: string; reason: string };

/** A readable refusal naming the newer Drone each checked release needs. */
export function incompatibilityMessage(
	name: string,
	refused: readonly Refusal[],
	requested: boolean,
): string {
	const reasons = refused.map(({ version, reason }) => `${version} ${reason}`).join("; ");
	return requested
		? `${name}@${reasons}. This Drone cannot run that version; upgrade Drone to install it.`
		: `No release of ${name} can run on this Drone (newest ${refused.length} checked: ${reasons}). Upgrade Drone to install it.`;
}
