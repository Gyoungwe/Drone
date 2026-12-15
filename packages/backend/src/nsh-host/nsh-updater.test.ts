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
	DEFAULT_LATEST_RELEASE_URL,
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

it("queries latest release via rate-limit-free web redirect by default with zero api.github.com calls", async () => {
	const dmgHash = "c".repeat(64);
	const requestedUrls: string[] = [];
	const mockFetch = async (url: string) => {
		requestedUrls.push(url);
		if (url === "https://github.com/Gyoungwe/Drone/releases/latest") {
			return new Response(null, {
				status: 302,
				headers: { location: "https://github.com/Gyoungwe/Drone/releases/tag/v0.40.0" },
			});
		}
		if (url === "https://github.com/Gyoungwe/Drone/releases/download/v0.40.0/SHA256SUMS") {
			return new Response(`${dmgHash}  drone-mac-arm64.dmg\n`, { status: 200 });
		}
		return new Response("not found", { status: 404 });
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
	expect(requestedUrls.some((u) => u.includes("api.github.com"))).toBe(false);

	const upToDate = await checkForNshUpdate({
		currentVersion: "0.40.0",
		platform: "darwin",
		arch: "arm64",
		fetchImpl: mockFetch,
	});
	expect(upToDate.updateAvailable).toBe(false);
	expect(upToDate.expectedSha256).toBeNull();
});

it("falls back to web redirect on explicit API 403/429 and scopes Bearer token to hop-0 api.github.com only", async () => {
	const dmgHash = "d".repeat(64);
	for (const rateLimitStatus of [403, 429]) {
		const info = await checkForNshUpdate({
			currentVersion: "0.40.2",
			platform: "darwin",
			arch: "arm64",
			releaseUrl: DEFAULT_LATEST_RELEASE_URL,
			fetchImpl: async (url) => {
				if (url === DEFAULT_LATEST_RELEASE_URL) {
					return new Response("rate limit exceeded", { status: rateLimitStatus });
				}
				if (url === "https://github.com/Gyoungwe/Drone/releases/latest") {
					return new Response(null, {
						status: 302,
						headers: { location: "https://github.com/Gyoungwe/Drone/releases/tag/v0.40.4" },
					});
				}
				return new Response(`${dmgHash}  drone-mac-arm64.dmg\n`, { status: 200 });
			},
		});
		expect(info.latestVersion).toBe("0.40.4");
		expect(info.expectedSha256).toBe(dmgHash);
	}

	const seenHeaders: Array<{ url: string; auth: string | undefined }> = [];
	const body = await fetchAllowlistedText(DEFAULT_LATEST_RELEASE_URL, {
		env: { GITHUB_TOKEN: "ghp_secret_test_token" },
		fetchImpl: async (url, init) => {
			const headers = (init?.headers ?? {}) as Record<string, string>;
			seenHeaders.push({ url, auth: headers.Authorization });
			if (url === DEFAULT_LATEST_RELEASE_URL) {
				return new Response(null, {
					status: 302,
					headers: { location: "https://objects.githubusercontent.com/redirected-asset" },
				});
			}
			return new Response("ok", { status: 200 });
		},
	});
	expect(body).toBe("ok");
	expect(seenHeaders).toEqual([
		{ url: DEFAULT_LATEST_RELEASE_URL, auth: "Bearer ghp_secret_test_token" },
		{ url: "https://objects.githubusercontent.com/redirected-asset", auth: undefined },
	]);

	let githubAuth: string | undefined;
	await fetchAllowlistedText("https://github.com/Gyoungwe/Drone/releases/download/v0.40.4/SHA256SUMS", {
		env: { GH_TOKEN: "ghp_should_never_send" },
		fetchImpl: async (_url, init) => {
			githubAuth = ((init?.headers ?? {}) as Record<string, string>).Authorization;
			return new Response("ok", { status: 200 });
		},
	});
	expect(githubAuth).toBeUndefined();

	let fallbackAuth: string | undefined;
	await fetchAllowlistedText(DEFAULT_LATEST_RELEASE_URL, {
		env: { GITHUB_TOKEN: "   ", GH_TOKEN: "ghp_fallback_token" },
		fetchImpl: async (_url, init) => {
			fallbackAuth = ((init?.headers ?? {}) as Record<string, string>).Authorization;
			return new Response("{}", { status: 200 });
		},
	});
	expect(fallbackAuth).toBe("Bearer ghp_fallback_token");

	let injectedAuth: string | undefined;
	await fetchAllowlistedText(DEFAULT_LATEST_RELEASE_URL, {
		env: { GITHUB_TOKEN: "ghp_bad\r\nX-Evil: 1" },
		fetchImpl: async (_url, init) => {
			injectedAuth = ((init?.headers ?? {}) as Record<string, string>).Authorization;
			return new Response("{}", { status: 200 });
		},
	});
	expect(injectedAuth).toBeUndefined();
});

it("canonicalizes web redirect releaseUrl (strips query/hash) and enforces exact 5-redirect cap", async () => {
	const info = await checkForNshUpdate({
		currentVersion: "0.40.3",
		platform: "darwin",
		arch: "arm64",
		fetchImpl: async (url) => {
			if (url === "https://github.com/Gyoungwe/Drone/releases/latest") {
				return new Response(null, {
					status: 302,
					headers: { location: "https://github.com/Gyoungwe/Drone/releases/tag/v0.40.4?ref=evil#frag" },
				});
			}
			return new Response(`${"e".repeat(64)}  drone-mac-arm64.dmg\n`, { status: 200 });
		},
	});
	expect(info.releaseUrl).toBe("https://github.com/Gyoungwe/Drone/releases/tag/v0.40.4");

	let hops = 0;
	await expect(
		checkForNshUpdate({
			currentVersion: "0.40.3",
			platform: "darwin",
			arch: "arm64",
			fetchImpl: async () => {
				hops += 1;
				return new Response(null, {
					status: 302,
					headers: {
						location:
							hops <= 5
								? `https://github.com/Gyoungwe/Drone/releases/hop-${hops}`
								: "https://github.com/Gyoungwe/Drone/releases/tag/v0.40.4",
					},
				});
			},
		}),
	).rejects.toMatchObject({ code: "UPDATE_REDIRECT_LIMIT" });
	expect(hops).toBe(6);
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
