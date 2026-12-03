import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import backendManifest from "../../package.json";
import { VERSION as PI_VERSION } from "../session-engine/sdk";
import {
	createFirstPartyReleaseResolver,
	type FirstPartyReleaseFetcher,
	isFirstPartyPackageName,
} from "./first-party-releases";

const catalogUrl = "https://api.github.com/repos/Gyoungwe/drone-pi-extensions/releases";
const name = "@gyoungwe/sample-plugin";
const other = "@gyoungwe/peer-plugin";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

type Asset = { name: string; browser_download_url: string; digest?: string };

async function fixture(root: string) {
	const agentDir = join(root, "agent with spaces");
	const catalog: unknown[] = [];
	const routes = new Map<string, () => Response>([[catalogUrl, () => Response.json(catalog)]]);
	const fetcher = vi.fn<FirstPartyReleaseFetcher>(
		async (url) => routes.get(url)?.() ?? new Response(null, { status: 404 }),
	);
	const resolve = createFirstPartyReleaseResolver(agentDir, { fetcher });
	async function publish(name: string, version: string, identity = { name, version }, manifest?: unknown) {
		const directory = await mkdtemp(join(root, "archive-"));
		const slug = name.split("/").at(-1);
		const tag = `${slug}-v${version}`;
		const filename = `gyoungwe-${slug}-${version}.tgz`;
		const archive = join(directory, filename);
		await mkdir(join(directory, "package"));
		await writeFile(join(directory, "package", "package.json"), JSON.stringify(identity));
		if (manifest !== undefined)
			await writeFile(join(directory, "package", "plugin.manifest.json"), JSON.stringify(manifest));
		execFileSync("tar", ["-czf", archive, "-C", directory, "package"]);
		const bytes = await readFile(archive);
		const row = `${sha256(bytes)}  ${filename}\n`;
		const base = `https://github.com/Gyoungwe/drone-pi-extensions/releases/download/${tag}`;
		const tarball: Asset = {
			name: filename,
			browser_download_url: `${base}/${filename}`,
			digest: `sha256:${sha256(bytes)}`,
		};
		const checksum: Asset = {
			name: "SHA256SUMS",
			browser_download_url: `${base}/SHA256SUMS`,
			digest: `sha256:${sha256(Buffer.from(row))}`,
		};
		const release = { tag_name: tag, draft: false, prerelease: false, assets: [tarball, checksum] };
		catalog.push(release);
		routes.set(tarball.browser_download_url, () => new Response(bytes));
		routes.set(checksum.browser_download_url, () => new Response(row));
		return { release, tarball, checksum, row, bytes };
	}
	return { agentDir, catalog, routes, fetcher, resolve, publish };
}

function testRelease(label: string, test: (state: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
	it(label, async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-releases-"));
		try {
			await test(await fixture(root));
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
}

testRelease(
	"shares the release index and stages exact stable versions in the digest cache",
	async (state) => {
		const older = await state.publish(name, "1.9.0");
		const latest = await state.publish(name, "1.10.0");
		await state.publish(other, "2.1.3");
		(await state.publish(name, "4.0.0")).release.draft = true;
		(await state.publish(name, "3.0.0")).release.prerelease = true;
		await state.publish(name, "7.0.0-beta.1");
		await state.publish(name, "01.11.0");
		const [selected, peer, rollback] = await Promise.all([
			state.resolve(name),
			state.resolve(other),
			state.resolve(name, "1.9.0"),
		]);
		expect(selected).toMatchObject({
			name,
			version: "1.10.0",
			sha256: sha256(latest.bytes),
			bytes: latest.bytes,
		});
		expect(peer).toMatchObject({ name: other, version: "2.1.3" });
		expect(rollback).toMatchObject({ version: "1.9.0", bytes: older.bytes });
		expect(fileURLToPath(selected.installSource.slice(`npm:${name}@`.length))).toBe(selected.tarballPath);
		expect(basename(selected.tarballPath)).toBe(`${name.split("/").at(-1)}-1.10.0-${selected.sha256}.tgz`);
		expect(await readFile(selected.tarballPath)).toEqual(latest.bytes);
		if (process.platform !== "win32") {
			expect((await stat(selected.tarballPath)).mode & 0o777).toBe(0o600);
			expect((await stat(join(state.agentDir, "release-cache"))).mode & 0o777).toBe(0o700);
		}
		expect(await readdir(join(state.agentDir, "release-cache"))).toHaveLength(3);
		expect(state.fetcher.mock.calls.filter(([url]) => url === catalogUrl)).toHaveLength(1);
		await expect(state.resolve(name, "2.0.0")).rejects.toMatchObject({ code: "unavailable" });
	},
);

testRelease(
	"rehashes a cache hit and rejects corrupt bytes without replacing the cached file",
	async (state) => {
		const { tarball } = await state.publish(name, "1.0.0");
		const first = await state.resolve(name);
		await expect(state.resolve(name)).resolves.toEqual(first);
		await writeFile(first.tarballPath, "corrupt");
		await expect(state.resolve(name)).rejects.toMatchObject({ code: "operation-failed" });
		expect(await readFile(first.tarballPath, "utf8")).toBe("corrupt");
		expect(state.fetcher.mock.calls.filter(([url]) => url === tarball.browser_download_url)).toHaveLength(1);
	},
);

testRelease("rejects a redirected cache directory", async (state) => {
	await state.publish(name, "1.0.0");
	await mkdir(state.agentDir);
	const elsewhere = await mkdtemp(join(state.agentDir, "elsewhere-"));
	await symlink(elsewhere, join(state.agentDir, "release-cache"), "junction");
	await expect(state.resolve(name)).rejects.toMatchObject({ code: "operation-failed" });
	expect(await readdir(elsewhere)).toEqual([]);
});

testRelease("checks the optional GitHub digests and the single exact checksum row", async (state) => {
	const { tarball, checksum, row, bytes } = await state.publish(name, "1.0.0");
	const resolve = () => createFirstPartyReleaseResolver(state.agentDir, { fetcher: state.fetcher })(name);
	tarball.digest = "sha1:malformed";
	await expect(resolve()).rejects.toMatchObject({ code: "operation-failed" });
	tarball.digest = `sha256:${"0".repeat(64)}`;
	await expect(resolve()).rejects.toMatchObject({ code: "operation-failed" });
	tarball.digest = `sha256:${sha256(bytes)}`;
	for (const badRow of [row.repeat(2), row.replace(tarball.name, `./${tarball.name}`)]) {
		checksum.digest = `sha256:${sha256(Buffer.from(badRow))}`;
		state.routes.set(checksum.browser_download_url, () => new Response(badRow));
		await expect(resolve()).rejects.toMatchObject({ code: "operation-failed" });
	}
	state.routes.set(checksum.browser_download_url, () => new Response(row));
	await expect(resolve()).rejects.toMatchObject({ code: "operation-failed" });
	expect(state.fetcher.mock.calls.some(([url]) => url === tarball.browser_download_url)).toBe(false);
});

testRelease("accepts an absent GitHub digest only if the archive agrees with SHA256SUMS", async (state) => {
	const { checksum, tarball, bytes } = await state.publish(name, "1.0.0");
	delete tarball.digest;
	delete checksum.digest;
	state.routes.set(tarball.browser_download_url, () => new Response("tampered bytes"));
	await expect(state.resolve(name)).rejects.toMatchObject({ code: "operation-failed" });
	state.routes.set(tarball.browser_download_url, () => new Response(bytes));
	await expect(state.resolve(name)).resolves.toMatchObject({ version: "1.0.0" });
});

testRelease("rejects a verified tarball with the wrong package name or version", async (state) => {
	await state.publish(name, "1.0.0", { name: other, version: "1.0.0" });
	await state.publish(name, "2.0.0", { name, version: "1.0.0" });
	for (const version of ["1.0.0", "2.0.0"]) {
		await expect(state.resolve(name, version)).rejects.toMatchObject({ code: "operation-failed" });
	}
});

testRelease("rejects an invalid tar header even when the download checksums agree", async (state) => {
	const { tarball, checksum, bytes } = await state.publish(name, "1.0.0");
	const contents = gunzipSync(bytes);
	contents.fill(0, 148, 156);
	const broken = gzipSync(contents);
	const digest = sha256(broken);
	const row = `${digest}  ${tarball.name}\n`;
	tarball.digest = `sha256:${digest}`;
	checksum.digest = `sha256:${sha256(Buffer.from(row))}`;
	state.routes.set(tarball.browser_download_url, () => new Response(broken));
	state.routes.set(checksum.browser_download_url, () => new Response(row));
	await expect(state.resolve(name)).rejects.toMatchObject({ code: "operation-failed" });
});

testRelease("requires the exact release asset names with no ambiguity", async (state) => {
	const { release, tarball, checksum } = await state.publish(name, "1.0.0");
	release.assets = [{ ...tarball, name: `extra-${tarball.name}` }, checksum];
	await expect(state.resolve(name)).rejects.toMatchObject({ code: "unavailable" });
	release.assets = [tarball, checksum, checksum];
	const resolve = createFirstPartyReleaseResolver(state.agentDir, { fetcher: state.fetcher });
	await expect(resolve(name)).rejects.toMatchObject({ code: "operation-failed" });
});

testRelease(
	"checks each redirect before requesting and permits only the known release hosts",
	async (state) => {
		const { tarball, bytes } = await state.publish(name, "1.0.0");
		const object = "https://objects.githubusercontent.com/fixture";
		const asset = "https://release-assets.githubusercontent.com/fixture";
		const foreign = "https://github.com.example.org/fixture";
		state.routes.set(tarball.browser_download_url, () => Response.redirect(object));
		state.routes.set(object, () => Response.redirect(foreign));
		await expect(state.resolve(name)).rejects.toMatchObject({ code: "operation-failed" });
		expect(state.fetcher.mock.calls.some(([url]) => url === foreign)).toBe(false);
		state.routes.set(object, () => Response.redirect(asset));
		state.routes.set(asset, () => new Response(bytes));
		await expect(state.resolve(name)).resolves.toMatchObject({ version: "1.0.0" });
		expect(state.fetcher.mock.calls.every(([, init]) => init.redirect === "manual")).toBe(true);
	},
);

testRelease("bounds announced and streamed asset sizes", async (state) => {
	const { tarball, checksum, row } = await state.publish(name, "1.0.0");
	state.routes.set(
		tarball.browser_download_url,
		() => new Response(null, { headers: { "content-length": "999999999" } }),
	);
	const overflow = { code: "operation-failed", message: "Release response exceeded its size limit" };
	await expect(state.resolve(name)).rejects.toMatchObject(overflow);
	state.routes.set(checksum.browser_download_url, () => new Response(row.repeat(1000)));
	await expect(state.resolve(name)).rejects.toMatchObject(overflow);
});

it("treats every @gyoungwe package except the plugin API as first-party", () => {
	expect([name, other, "@gyoungwe/not-yet-released"].every(isFirstPartyPackageName)).toBe(true);
	for (const outside of ["@gyoungwe/plugin-api", "@other/not-first-party", "@GYOUNGWE/upper", "plain"])
		expect(isFirstPartyPackageName(outside)).toBe(false);
});

testRelease(
	"fails closed for unoffered names, rate limits, missing releases and hung requests",
	async (state) => {
		for (const outside of ["@other/not-first-party", "@gyoungwe/plugin-api"])
			await expect(state.resolve(outside)).rejects.toMatchObject({ code: "unavailable" });
		expect(state.fetcher).not.toHaveBeenCalled();
		await state.publish(other, "1.0.0");
		await expect(state.resolve("@gyoungwe/not-yet-released")).rejects.toMatchObject({
			code: "unavailable",
		});
		expect(state.fetcher.mock.calls.map(([url]) => url)).toEqual([catalogUrl]);
		for (const status of [404, 429]) {
			state.routes.set(catalogUrl, () => new Response(null, { status }));
			const resolve = createFirstPartyReleaseResolver(state.agentDir, { fetcher: state.fetcher });
			await expect(resolve(name)).rejects.toMatchObject({ code: "unavailable" });
		}
		const stalled = vi.fn<FirstPartyReleaseFetcher>(() => new Promise(() => undefined));
		const resolve = createFirstPartyReleaseResolver(state.agentDir, { fetcher: stalled, timeoutMs: 15 });
		await expect(resolve(name)).rejects.toMatchObject({ code: "unavailable" });
		expect(stalled.mock.calls[0]?.[1].signal.aborted).toBe(true);
	},
);

const runs = { schemaVersion: 1, pi: { apiVersion: 1, minHostVersion: "1.1.0" }, drone: { pluginApi: 1 } };
const newerApi = { ...runs, drone: { pluginApi: 2 } };
const newerPi = { ...runs, pi: { apiVersion: 1, minHostVersion: "99.0.0" } };
const piOnly = { ...runs, hosts: ["native-pi"] };
const downloads = (state: Awaited<ReturnType<typeof fixture>>) =>
	state.fetcher.mock.calls.filter(([url]) => url.endsWith(".tgz")).map(([url]) => url.split("/").at(-1));

testRelease("installs the newest stable release this Drone can run", async (state) => {
	const compatible = await state.publish(name, "1.0.0", undefined, runs);
	await state.publish(name, "1.1.0", undefined, piOnly);
	await state.publish(name, "1.2.0", undefined, newerPi);
	await state.publish(name, "2.0.0", undefined, newerApi);
	(await state.publish(name, "2.1.0", undefined, runs)).release.draft = true;
	(await state.publish(name, "2.2.0", undefined, runs)).release.prerelease = true;
	await expect(state.resolve(name)).resolves.toMatchObject({
		version: "1.0.0",
		sha256: sha256(compatible.bytes),
		bytes: compatible.bytes,
	});
	expect(downloads(state)).toEqual(
		["2.0.0", "1.2.0", "1.1.0", "1.0.0"].map((v) => `gyoungwe-sample-plugin-${v}.tgz`),
	);
});

testRelease("refuses readably when no checked release can run, after a bounded search", async (state) => {
	await state.publish(name, "1.0.0", undefined, newerPi);
	await state.publish(name, "2.0.0", undefined, newerApi);
	await expect(state.resolve(name)).rejects.toMatchObject({
		code: "unavailable",
		message: `No release of @gyoungwe/sample-plugin can run on this Drone (newest 2 checked: 2.0.0 needs Drone Plugin API 2 (this Drone provides 1); 1.0.0 needs Pi 99.0.0 or later (this Drone bundles Pi ${PI_VERSION})). Upgrade Drone to install it.`,
	});
	for (const version of ["3.0.0", "4.0.0", "5.0.0", "6.0.0"])
		await state.publish(name, version, undefined, newerApi);
	await state.publish(name, "0.9.0", undefined, runs);
	const resolve = createFirstPartyReleaseResolver(state.agentDir, { fetcher: state.fetcher });
	await expect(resolve(name)).rejects.toThrow(/newest 5 checked: 6\.0\.0 .*; 2\.0\.0 /u);
	expect(downloads(state)).not.toContain("gyoungwe-sample-plugin-0.9.0.tgz");
});

testRelease("refuses a requested version this Drone cannot run and installs one it can", async (state) => {
	await state.publish(name, "1.0.0", undefined, runs);
	await state.publish(name, "2.0.0", undefined, newerApi);
	await expect(state.resolve(name, "2.0.0")).rejects.toMatchObject({
		code: "unavailable",
		message:
			"@gyoungwe/sample-plugin@2.0.0 needs Drone Plugin API 2 (this Drone provides 1). This Drone cannot run that version; upgrade Drone to install it.",
	});
	await expect(state.resolve(name, "1.0.0")).resolves.toMatchObject({ version: "1.0.0" });
});

testRelease(
	"an integrity failure stops the search instead of skipping to an older release",
	async (state) => {
		await state.publish(name, "1.0.0", undefined, runs);
		await state.publish(name, "2.0.0", { name, version: "1.0.0" }, newerApi);
		await expect(state.resolve(name)).rejects.toMatchObject({ code: "operation-failed" });
		expect(downloads(state)).toEqual(["gyoungwe-sample-plugin-2.0.0.tgz"]);
	},
);

testRelease("follows the release index pages GitHub links and only to this repository", async (state) => {
	await state.publish(name, "1.0.0", undefined, runs);
	await state.publish(name, "2.0.0", undefined, newerApi);
	await state.publish(other, "1.0.0");
	const [older, newest, peer] = state.catalog;
	const second = "https://api.github.com/repositories/42/releases?page=2";
	const third = "https://api.github.com/repositories/42/releases?page=3";
	const page = (releases: unknown[], next?: string) => () =>
		Response.json(
			releases,
			next ? { headers: { link: `<${next}>; rel="next", <${third}>; rel="last"` } } : {},
		);
	state.routes.set(catalogUrl, page([newest, peer], second));
	state.routes.set(second, page([], third));
	state.routes.set(third, page([older]));
	await expect(state.resolve(name)).resolves.toMatchObject({ version: "1.0.0" });
	const foreign = "https://api.github.com/repos/someone/else/releases?page=2";
	state.routes.set(catalogUrl, page([newest], foreign));
	const resolve = createFirstPartyReleaseResolver(state.agentDir, { fetcher: state.fetcher });
	await expect(resolve(name)).rejects.toMatchObject({ code: "operation-failed" });
	expect(state.fetcher.mock.calls.some(([url]) => url === foreign)).toBe(false);
});

testRelease("follows release index pages only on the GitHub API host", async (state) => {
	await state.publish(name, "1.0.0", undefined, runs);
	const offApi = "https://github.com/repos/Gyoungwe/drone-pi-extensions/releases?page=2";
	state.routes.set(catalogUrl, () => Response.json([], { headers: { link: `<${offApi}>; rel="next"` } }));
	state.routes.set(offApi, () => Response.json(state.catalog));
	await expect(state.resolve(name)).rejects.toMatchObject({ code: "operation-failed" });
	expect(state.fetcher.mock.calls.some(([url]) => url === offApi)).toBe(false);
});

testRelease("stops after 10 release index pages and says so", async (state) => {
	await state.publish(name, "1.0.0", undefined, runs);
	const loop = "https://api.github.com/repositories/42/releases?page=2";
	const page = () => Response.json([], { headers: { link: `<${loop}>; rel="next"` } });
	state.routes.set(catalogUrl, page);
	state.routes.set(loop, page);
	await expect(state.resolve(name)).rejects.toMatchObject({
		code: "unavailable",
		message: "No matching stable first-party release is among the newest 10 pages of GitHub releases",
	});
	expect(state.fetcher.mock.calls.filter(([url]) => url.startsWith("https://api.github.com/"))).toHaveLength(
		10,
	);
});

const hostApi = backendManifest.dependencies["@gyoungwe/plugin-api"];
const [hostMajor = 0, hostMinor = 0] = hostApi.split(".").map(Number);
const apiPin = (version: string) => ({
	"@gyoungwe/plugin-api": `https://github.com/Gyoungwe/Drone/releases/download/plugin-api-v${version}/gyoungwe-plugin-api-${version}.tgz`,
});
const pinned = (version: string, dependencies: Record<string, string>) => ({ name, version, dependencies });

testRelease("skips a release pinning a newer plugin-api and keeps no refused archive", async (state) => {
	const compatible = await state.publish(name, "1.0.0", pinned("1.0.0", apiPin(`${hostMajor}.0.0`)), runs);
	const newerMinor = `${hostMajor}.${hostMinor + 1}.0`;
	await state.publish(name, "1.1.0", pinned("1.1.0", apiPin(newerMinor)), runs);
	await state.publish(name, "1.2.0", pinned("1.2.0", apiPin(`${hostMajor - 1}.0.0`)), runs);
	await state.publish(name, "1.3.0", pinned("1.3.0", { "@gyoungwe/plugin-api": "^1.0.0" }), runs);
	const selected = await state.resolve(name);
	expect(selected).toMatchObject({ version: "1.0.0", sha256: sha256(compatible.bytes) });
	expect(await readdir(join(state.agentDir, "release-cache"))).toEqual([basename(selected.tarballPath)]);
	await expect(state.resolve(name, "1.1.0")).rejects.toMatchObject({
		code: "unavailable",
		message: `@gyoungwe/sample-plugin@1.1.0 needs @gyoungwe/plugin-api ${newerMinor} (this Drone provides ${hostApi}). This Drone cannot run that version; upgrade Drone to install it.`,
	});
	await expect(state.resolve(name, "1.3.0")).rejects.toThrow(/1\.3\.0 pins @gyoungwe\/plugin-api in a form/u);
	expect(await readdir(join(state.agentDir, "release-cache"))).toHaveLength(1);
});
