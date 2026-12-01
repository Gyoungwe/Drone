import { gunzipSync } from "node:zlib";
import { negotiateCapabilities, PLUGIN_API_VERSION, type PluginHost } from "@gyoungwe/plugin-api";
import backendManifest from "../../package.json";
import { VERSION as PI_VERSION } from "../session-engine/sdk";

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

function isPluginHost(value: unknown): value is PluginHost {
	return value === "native-pi" || value === "drone-desktop";
}

const PLUGIN_API = "@gyoungwe/plugin-api";
const PLUGIN_API_RELEASE =
	/^https:\/\/github\.com\/Gyoungwe\/Drone\/releases\/download\/plugin-api-v(\d+\.\d+\.\d+)\/gyoungwe-plugin-api-\1\.tgz$/u;

/** The plugin-api version a dependency pins: an exact version or its canonical Release tarball. */
function pinnedPluginApi(spec: unknown): string | undefined {
	if (typeof spec !== "string") return undefined;
	return /^\d+\.\d+\.\d+$/u.test(spec) ? spec : PLUGIN_API_RELEASE.exec(spec)?.[1];
}

function hostPluginApi(): string {
	const version = pinnedPluginApi(backendManifest.dependencies[PLUGIN_API]);
	if (!version) throw new Error(`This Drone must depend on an exact ${PLUGIN_API} version`);
	return version;
}

const HOST_PLUGIN_API = hostPluginApi();

const majorMinor = (version: string) => {
	const [major = Number.NaN, minor = Number.NaN] = version.split(".").map(Number);
	return { major, minor };
};

/** A pinned plugin-api runs here only on this Drone's major line and no newer minor; unreadable pins do not. */
function pluginApiIncompatibility(packageJson: unknown): string | undefined {
	const spec = record(record(packageJson)?.dependencies)?.[PLUGIN_API];
	if (spec === undefined) return undefined;
	const required = pinnedPluginApi(spec);
	if (!required)
		return `pins ${PLUGIN_API} in a form this Drone cannot read, so it is treated as incompatible`;
	const need = majorMinor(required);
	const have = majorMinor(HOST_PLUGIN_API);
	if (need.major === have.major && need.minor <= have.minor) return undefined;
	return `needs ${PLUGIN_API} ${required} (this Drone provides ${HOST_PLUGIN_API})`;
}

/** Why this Drone cannot run an archive: its plugin-api pin first, then its Drone manifest. */
export function hostIncompatibility({ packageJson, pluginManifest }: ArchiveManifests): string | undefined {
	return pluginApiIncompatibility(packageJson) ?? manifestIncompatibility(pluginManifest);
}

/**
 * Judged by the plugin-api negotiation on the existing manifest fields
 * (`drone.pluginApi`, `pi.minHostVersion`, `hosts`).
 * A package without a Drone manifest declares no host requirement.
 */
function manifestIncompatibility(manifest: unknown): string | undefined {
	const declared = record(manifest);
	if (!declared) return undefined;
	const pluginApi = record(declared.drone)?.pluginApi;
	const minHostVersion = record(declared.pi)?.minHostVersion;
	const hosts = Array.isArray(declared.hosts) ? declared.hosts : [];
	const result = negotiateCapabilities(
		{
			pluginApi: typeof pluginApi === "number" ? pluginApi : PLUGIN_API_VERSION,
			...(typeof minHostVersion === "string" ? { minHostVersion } : {}),
			...(hosts.length ? { hosts: hosts.filter(isPluginHost) } : {}),
		},
		{
			host: "drone-desktop",
			hostVersion: PI_VERSION,
			pluginApiVersion: PLUGIN_API_VERSION,
			capabilities: [],
		},
	);
	if (result.reason === "plugin-api")
		return `needs Drone Plugin API ${result.pluginApi} (this Drone provides ${PLUGIN_API_VERSION})`;
	if (result.reason === "host-version")
		return `needs Pi ${String(minHostVersion)} or later (this Drone bundles Pi ${PI_VERSION})`;
	if (result.reason === "host") return "does not declare Drone Desktop support";
	return result.message;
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
