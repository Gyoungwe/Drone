import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	assertAllowedUpdateUrl,
	checkForNshUpdate,
	compareSemver,
	fetchAllowlistedText,
	parseSha256Sums,
	verifyArtifactSha256,
} from "./nsh-updater";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

it("compares semver including prerelease identifiers", () => {
	expect(compareSemver("0.39.5", "0.39.5")).toBe(0);
	expect(compareSemver("0.40.0", "0.39.5")).toBe(1);
	expect(compareSemver("0.39.5", "0.40.0")).toBe(-1);
	expect(compareSemver("1.0.0", "1.0.0-rc.1")).toBe(1);
	expect(compareSemver("1.0.0-rc.2", "1.0.0-rc.1")).toBe(1);
	expect(compareSemver("1.0.0-alpha.2", "1.0.0-alpha.10")).toBe(-1);
	expect(compareSemver("1.0.0-beta", "1.0.0-1")).toBe(1);
	expect(() => compareSemver("not-a-version", "0.39.5")).toThrow("Invalid semver");
});

it("enforces HTTPS and strict GitHub host allowlist against SSRF", () => {
	expect(assertAllowedUpdateUrl("https://api.github.com/repos/Gyoungwe/Drone/releases/latest").hostname).toBe(
		"api.github.com",
	);
	expect(
		assertAllowedUpdateUrl("https://github.com/Gyoungwe/Drone/releases/download/v0.40.0/SHA256SUMS").hostname,
	).toBe("github.com");
	expect(assertAllowedUpdateUrl("https://objects.githubusercontent.com/some-blob").hostname).toBe(
		"objects.githubusercontent.com",
	);
	expect(assertAllowedUpdateUrl("https://release-assets.githubusercontent.com/some-blob").hostname).toBe(
		"release-assets.githubusercontent.com",
	);

	expect(() => assertAllowedUpdateUrl("http://api.github.com/repos/Gyoungwe/Drone/releases/latest")).toThrow(
		"HTTPS",
	);
	expect(() => assertAllowedUpdateUrl("https://evil.example.com/SHA256SUMS")).toThrow("not allowlisted");
	expect(() => assertAllowedUpdateUrl("https://169.254.169.254/latest/meta-data")).toThrow("not allowlisted");
	expect(() => assertAllowedUpdateUrl("https://user:pass@github.com/Gyoungwe/Drone")).toThrow("credentials");
	expect(() => assertAllowedUpdateUrl("https://github.com:8443/Gyoungwe/Drone")).toThrow("port");
});

it("blocks redirect SSRF to non-allowlisted hosts and enforces byte cap", async () => {
	await expect(
		fetchAllowlistedText("https://github.com/Gyoungwe/Drone/releases/download/v0.40.0/SHA256SUMS", {
			fetchImpl: async () =>
				new Response(null, {
					status: 302,
					headers: { location: "https://evil.attacker.invalid/payload" },
				}),
		}),
	).rejects.toThrow("not allowlisted");

	// Allow redirect to objects.githubusercontent.com
	let calls = 0;
	const body = await fetchAllowlistedText(
		"https://github.com/Gyoungwe/Drone/releases/download/v0.40.0/SHA256SUMS",
		{
			fetchImpl: async (url) => {
				calls += 1;
				if (url.startsWith("https://github.com/")) {
					return new Response(null, {
						status: 302,
						headers: { location: "https://objects.githubusercontent.com/release/SHA256SUMS" },
					});
				}
				return new Response("ok-body", { status: 200 });
			},
		},
	);
	expect(calls).toBe(2);
	expect(body).toBe("ok-body");

	await expect(
		fetchAllowlistedText("https://api.github.com/repos/Gyoungwe/Drone/releases/latest", {
			maxBytes: 16,
			fetchImpl: async () => new Response("x".repeat(64), { status: 200 }),
		}),
	).rejects.toThrow("byte limit");
});

it("verifies artifact SHA-256 in constant time and rejects tampered/missing/symlinked files", async () => {
	const dir = await mkdtemp(join(tmpdir(), "drone-updater-sha-"));
	try {
		const payload = Buffer.from("drone-dmg-bytes-v0.40.0");
		const digest = sha256(payload);
		const dmgPath = join(dir, "drone-mac-arm64.dmg");
		await writeFile(dmgPath, payload);
		const sumsText = `${digest}  drone-mac-arm64.dmg\n`;

		const res = await verifyArtifactSha256(dmgPath, "drone-mac-arm64.dmg", sumsText);
		expect(res).toEqual({ verified: true, assetName: "drone-mac-arm64.dmg", sha256: digest });

		await expect(verifyArtifactSha256(dmgPath, "drone-windows-x64.zip", sumsText)).rejects.toThrow(
			"No SHA-256 entry",
		);

		await writeFile(dmgPath, Buffer.from("tampered-bytes"));
		await expect(verifyArtifactSha256(dmgPath, "drone-mac-arm64.dmg", sumsText)).rejects.toThrow(
			"SHA-256 mismatch",
		);

		if (process.platform !== "win32") {
			const linkPath = join(dir, "link.dmg");
			await symlink(dmgPath, linkPath);
			await expect(verifyArtifactSha256(linkPath, "drone-mac-arm64.dmg", sumsText)).rejects.toThrow(
				"non-symlink regular file",
			);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it("rejects malformed, duplicate, or path-traversal SHA256SUMS entries and invalid semver", () => {
	expect(() => parseSha256Sums("not-a-hash  drone.dmg")).toThrow("Malformed SHA256SUMS");
	expect(() => parseSha256Sums(`${"a".repeat(64)}  ../evil.dmg`)).toThrow("Unsafe asset name");
	expect(() =>
		parseSha256Sums(`${"a".repeat(64)}  drone-mac-arm64.dmg\n${"b".repeat(64)}  drone-mac-arm64.dmg\n`),
	).toThrow("Duplicate SHA256SUMS");
	expect(() => compareSemver("01.2.3", "1.2.3")).toThrow("Invalid semver");
	expect(() => compareSemver("1.0.0-alpha..1", "1.0.0")).toThrow("Invalid semver");
	expect(compareSemver("1.0.0-9007199254740993", "1.0.0-9007199254740992")).toBe(1);
});

it("queries latest release and requires SHA256SUMS entry for update", async () => {
	const dmgHash = "c".repeat(64);
	const mockFetch = async (url: string) => {
		if (url.includes("/releases/latest")) {
			return new Response(
				JSON.stringify({
					tag_name: "v0.40.0",
					html_url: "https://github.com/Gyoungwe/Drone/releases/tag/v0.40.0",
					assets: [
						{
							name: "drone-mac-arm64.dmg",
							browser_download_url:
								"https://github.com/Gyoungwe/Drone/releases/download/v0.40.0/drone-mac-arm64.dmg",
						},
						{
							name: "SHA256SUMS",
							browser_download_url: "https://github.com/Gyoungwe/Drone/releases/download/v0.40.0/SHA256SUMS",
						},
					],
				}),
				{ status: 200 },
			);
		}
		return new Response(`${dmgHash}  drone-mac-arm64.dmg\n`, { status: 200 });
	};

	const info = await checkForNshUpdate({
		currentVersion: "0.39.5",
		platform: "darwin",
		arch: "arm64",
		fetchImpl: mockFetch,
	});
	expect(info).toEqual({
		currentVersion: "0.39.5",
		latestVersion: "0.40.0",
		updateAvailable: true,
		releaseUrl: "https://github.com/Gyoungwe/Drone/releases/tag/v0.40.0",
		assetName: "drone-mac-arm64.dmg",
		assetDownloadUrl: "https://github.com/Gyoungwe/Drone/releases/download/v0.40.0/drone-mac-arm64.dmg",
		expectedSha256: dmgHash,
	});

	const upToDate = await checkForNshUpdate({
		currentVersion: "0.40.0",
		platform: "darwin",
		arch: "arm64",
		fetchImpl: mockFetch,
	});
	expect(upToDate.updateAvailable).toBe(false);
	expect(upToDate.expectedSha256).toBeNull();
});

it("blocks HTTP downgrade redirects, cancels leaked bodies, enforces timeout, and rejects FIFO/NUL", async () => {
	let cancelled = 0;
	const makeTrackedResponse = (status: number, headers?: Record<string, string>) => {
		const stream = new ReadableStream({
			pull(controller) {
				controller.enqueue(new Uint8Array(1024));
			},
			cancel() {
				cancelled += 1;
			},
		});
		return new Response(stream, { status, headers });
	};

	await expect(
		fetchAllowlistedText("https://github.com/Gyoungwe/Drone/releases/download/v0.40.0/SHA256SUMS", {
			fetchImpl: async () =>
				makeTrackedResponse(302, { location: "http://objects.githubusercontent.com/downgrade" }),
		}),
	).rejects.toThrow("HTTPS");
	expect(cancelled).toBe(1);

	await expect(
		fetchAllowlistedText("https://api.github.com/repos/Gyoungwe/Drone/releases/latest", {
			fetchImpl: async () => makeTrackedResponse(500),
		}),
	).rejects.toThrow("HTTP 500");
	expect(cancelled).toBe(2);

	await expect(
		fetchAllowlistedText("https://api.github.com/repos/Gyoungwe/Drone/releases/latest", {
			timeoutMs: 15,
			fetchImpl: (_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
				}),
		}),
	).rejects.toThrow("aborted");

	expect(() => parseSha256Sums(`${"a".repeat(64)}  drone\0evil.dmg`)).toThrow("Unsafe asset name");

	if (process.platform !== "win32") {
		const dir = await mkdtemp(join(tmpdir(), "drone-updater-fifo-"));
		try {
			const fifoPath = join(dir, "pipe.dmg");
			execFileSync("mkfifo", [fifoPath], { stdio: "pipe" });
			await expect(
				verifyArtifactSha256(fifoPath, "pipe.dmg", `${"a".repeat(64)}  pipe.dmg\n`),
			).rejects.toThrow("non-symlink regular file");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}
});
