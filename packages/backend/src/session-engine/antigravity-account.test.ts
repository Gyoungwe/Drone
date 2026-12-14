import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runNetworkModelRefresh } from "../settings/antigravity-auth-compat";
import { SettingsService } from "../settings/settings";
import { extractEmailFromIdToken, resolveAntigravityAccountEmail } from "./antigravity-account";
import { ANTIGRAVITY_PROVIDER_ID, droneAntigravityDirs } from "./antigravity-cli-login";
import { detectAntigravityStatus } from "./antigravity-local";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeFakeJwt(payload: Record<string, unknown>): string {
	const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${header}.${body}.synthetic-signature`;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("antigravity-account email resolution", () => {
	it("extracts valid email from id_token JWT payload and safely returns null on malformed tokens", () => {
		const jwt = makeFakeJwt({ email: "researcher@example.edu", email_verified: true });
		expect(extractEmailFromIdToken(jwt)).toBe("researcher@example.edu");
		expect(extractEmailFromIdToken(makeFakeJwt({ email: "not-an-email" }))).toBeNull();
		expect(extractEmailFromIdToken("corrupted-not-jwt")).toBeNull();
		expect(extractEmailFromIdToken("a.!!!invalid-json!!!.c")).toBeNull();
		expect(extractEmailFromIdToken(undefined)).toBeNull();
	});
});

describe("antigravity-account drone-login & settings integration", () => {
	it("prefers antigravity-oauth-token-unified and never falls back to global ~/.gemini/google_accounts.json", async () => {
		const agentDir = await makeTempDir("drone-agent-");
		const homeDir = await makeTempDir("drone-home-");
		const { geminiDir, appDataDir } = droneAntigravityDirs(agentDir);
		await mkdir(appDataDir, { recursive: true });
		await mkdir(join(homeDir, ".gemini"), { recursive: true });
		await writeFile(
			join(homeDir, ".gemini", "google_accounts.json"),
			JSON.stringify({ active: "old-global@example.com" }),
			"utf8",
		);

		expect(
			resolveAntigravityAccountEmail({
				agentDir,
				homeDir,
				hasDroneLogin: true,
				source: "agy-cli",
			}),
		).toBeNull();

		await writeFile(
			join(geminiDir, "oauth_creds.json"),
			JSON.stringify({ id_token: makeFakeJwt({ email: "drone-oauth@example.com" }) }),
			"utf8",
		);
		expect(
			resolveAntigravityAccountEmail({
				agentDir,
				homeDir,
				hasDroneLogin: true,
				source: "agy-cli",
			}),
		).toBe("drone-oauth@example.com");

		await writeFile(
			join(appDataDir, "antigravity-oauth-token-unified"),
			JSON.stringify({
				token: { access_token: "ya29.secret-unified-token" },
				unified: true,
				id_token_email: "vennariinouye@gmail.com",
				tier_display_name: "Google AI Pro",
			}),
			"utf8",
		);
		expect(
			resolveAntigravityAccountEmail({
				agentDir,
				homeDir,
				hasDroneLogin: true,
				source: "agy-cli",
			}),
		).toBe("vennariinouye@gmail.com");
	});
});

describe("antigravity-account detectAntigravityStatus integration", () => {
	it("surfaces resolved account in detectAntigravityStatus instead of hardcoding null", async () => {
		const agentDir = await makeTempDir("drone-agent-");
		const homeDir = await makeTempDir("drone-home-");
		const profileTokenDir = droneAntigravityDirs(agentDir).appDataDir;
		await mkdir(profileTokenDir, { recursive: true });
		await writeFile(
			join(profileTokenDir, "acp_token.json"),
			JSON.stringify({
				refresh_token: "synthetic-refresh-token",
				id_token: makeFakeJwt({ email: "scientist@lab.org" }),
			}),
			"utf8",
		);

		const status = await detectAntigravityStatus({
			agentDir,
			homeDir,
			env: { PATH: "" },
			platform: "darwin",
			includeVersion: false,
			keychainHasEntry: async () => false,
		});
		expect(status.loggedIn).toBe(true);
		expect(status.authMode).toBe("profile-oauth");
		expect(status.account).toBe("scientist@lab.org");
		expect(JSON.stringify(status)).not.toContain("synthetic-refresh-token");
	});
});

describe("SettingsService.listProviders Antigravity account label", () => {
	it("calls detectAntigravity once in SettingsService.listProviders and formats authLabel as OAuth · <email>", async () => {
		const detectSpy = vi.fn(async () => ({ account: "lab.user@example.edu" }));
		const runtime = {
			refresh: vi.fn(async () => ({ aborted: false })),
			getProviders: vi.fn(() => [
				{ id: "openai", name: "OpenAI", auth: {} },
				{
					id: ANTIGRAVITY_PROVIDER_ID,
					name: "Antigravity",
					auth: { oauth: { loginLabel: "Google", isSubscription: true } },
				},
			]),
			getProviderAuthStatus: vi.fn((id: string) =>
				id === ANTIGRAVITY_PROVIDER_ID
					? { configured: true, source: "oauth", label: "OAuth" }
					: { configured: false, source: "none", label: "" },
			),
			getModels: vi.fn(() => []),
		} as unknown as ModelRuntime;

		const service = new SettingsService(async () => runtime, detectSpy);
		const list = await service.listProviders();
		expect(detectSpy).toHaveBeenCalledTimes(1);
		const agy = list.find((p) => p.id === ANTIGRAVITY_PROVIDER_ID);
		expect(agy?.authLabel).toBe("OAuth · lab.user@example.edu");
	});

	it("gives antigravity targeted network refresh at least 35s timeout", async () => {
		const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
		const refresh = vi.fn(async () => ({ aborted: false }));
		const runtime = {
			refresh,
			getModels: vi.fn(() => [{ api: "agy-stream" }]),
			getProviders: vi.fn(() => [{ id: ANTIGRAVITY_PROVIDER_ID }]),
		} as unknown as ModelRuntime;
		try {
			await runNetworkModelRefresh({
				runtime,
				agentDir: "/tmp/agent",
				hasDroneLogin: () => true,
				timeoutMs: 15_000,
				targetProviderId: ANTIGRAVITY_PROVIDER_ID,
			});
			expect(timeoutSpy).toHaveBeenCalledWith(35_000);
		} finally {
			timeoutSpy.mockRestore();
		}
	});
});
