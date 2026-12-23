import { expect, it } from "vitest";
import {
	makeSingleFileTarGz,
	makeTestKeyPair,
	signHotManifest,
} from "../../../test/helpers/updates-test-helpers";
import {
	NSH_HOT_MANIFEST_FILENAME,
	NSH_HOT_MANIFEST_SIG_FILENAME,
	verifyNshHotManifest,
} from "../nsh-updater-crypto";
import { DEFAULT_LATEST_DOWNLOAD_BASE_URL, DEFAULT_LATEST_WEB_RELEASE_URL } from "../nsh-updater-release";
import { fetchRemoteHotBundle } from "./updates-env";

it("fetches hot-update manifest and signature via direct latest/download URLs with zero api.github.com calls", async () => {
	const { privatePem, publicPem } = makeTestKeyPair();
	const tgz = makeSingleFileTarGz("host/index.mjs", 'export const v = "0.40.4";\n');
	const pkg = signHotManifest("0.40.4", 40_004, tgz, privatePem);
	const requestedUrls: string[] = [];

	const bundle = await fetchRemoteHotBundle({}, async (url) => {
		requestedUrls.push(url);
		if (url === `${DEFAULT_LATEST_DOWNLOAD_BASE_URL}/${NSH_HOT_MANIFEST_FILENAME}`) {
			return new Response(null, {
				status: 302,
				headers: { location: "https://release-assets.githubusercontent.com/manifest-blob" },
			});
		}
		if (url === "https://release-assets.githubusercontent.com/manifest-blob") {
			return new Response(new Uint8Array(pkg.rawManifest), { status: 200 });
		}
		if (url === `${DEFAULT_LATEST_DOWNLOAD_BASE_URL}/${NSH_HOT_MANIFEST_SIG_FILENAME}`) {
			return new Response(`${pkg.sigBase64}\n`, { status: 200 });
		}
		return new Response("not found", { status: 404 });
	});

	expect(requestedUrls.some((u) => u.includes("api.github.com"))).toBe(false);
	expect(bundle.latestVersion).toBe("0.40.4");
	expect(bundle.releaseNotes).toBe("Release 0.40.4");
	expect(bundle.tarballUrl).toBe(
		`https://github.com/Gyoungwe/Drone/releases/download/v0.40.4/${pkg.filename}`,
	);
	expect(bundle.rawManifestBytes).not.toBeNull();
	expect(bundle.sigBase64).toBe(pkg.sigBase64);
	const verified = verifyNshHotManifest(bundle.rawManifestBytes ?? Buffer.alloc(0), bundle.sigBase64 ?? "", {
		highWaterSeq: 0,
		shellVersion: "0.40.3",
		publicKeys: { v1: publicPem },
		expectedTarballBytes: tgz,
	});
	expect(verified.ok).toBe(true);
});

it("falls back to web release redirect with zero api.github.com calls when latest release has no hot manifest (404)", async () => {
	const requestedUrls: string[] = [];
	const bundle = await fetchRemoteHotBundle({}, async (url) => {
		requestedUrls.push(url);
		if (url === DEFAULT_LATEST_WEB_RELEASE_URL) {
			return new Response(null, {
				status: 302,
				headers: { location: "https://github.com/Gyoungwe/Drone/releases/tag/v0.40.3" },
			});
		}
		return new Response("Not Found", { status: 404 });
	});

	expect(requestedUrls.some((u) => u.includes("api.github.com"))).toBe(false);
	expect(bundle).toEqual({
		latestVersion: "0.40.3",
		releaseNotes: "",
		rawManifestBytes: null,
		sigBase64: null,
		tarballUrl: null,
	});
});

it("fails closed when manifest exists but signature is missing (404) or empty, and rejects traversal filenames", async () => {
	const { privatePem } = makeTestKeyPair();
	const tgz = makeSingleFileTarGz("host/index.mjs", "ok");
	const pkg = signHotManifest("0.40.4", 40_004, tgz, privatePem);

	await expect(
		fetchRemoteHotBundle({}, async (url) => {
			if (url.endsWith(NSH_HOT_MANIFEST_FILENAME)) {
				return new Response(new Uint8Array(pkg.rawManifest), { status: 200 });
			}
			return new Response("Not Found", { status: 404 });
		}),
	).rejects.toMatchObject({ code: "UPDATE_HTTP_ERROR" });

	await expect(
		fetchRemoteHotBundle({}, async (url) => {
			if (url.endsWith(NSH_HOT_MANIFEST_FILENAME)) {
				return new Response(new Uint8Array(pkg.rawManifest), { status: 200 });
			}
			return new Response("   \n", { status: 200 });
		}),
	).rejects.toMatchObject({ code: "UPDATE_VERIFY_FAILED" });

	const traversalManifest = Buffer.from(
		JSON.stringify({ version: "0.40.4", bundle: { filename: "../../evil.tgz" }, notes: "bad" }),
		"utf8",
	);
	const bundle = await fetchRemoteHotBundle({}, async (url) => {
		if (url.endsWith(NSH_HOT_MANIFEST_FILENAME)) {
			return new Response(new Uint8Array(traversalManifest), { status: 200 });
		}
		return new Response("dummysig", { status: 200 });
	});
	expect(bundle.tarballUrl).toBeNull();

	const loopbackBundle = await fetchRemoteHotBundle(
		{ DRONE_UPDATE_BASE_URL: "http://127.0.0.1:43199" },
		async (url) => {
			if (url.endsWith(NSH_HOT_MANIFEST_FILENAME)) {
				return new Response(new Uint8Array(traversalManifest), { status: 200 });
			}
			return new Response("dummysig", { status: 200 });
		},
	);
	expect(loopbackBundle.tarballUrl).toBeNull();
});
