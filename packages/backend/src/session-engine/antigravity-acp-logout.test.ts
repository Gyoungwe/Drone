import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { ANTIGRAVITY_ACP_PROVIDER_ID, clearAntigravityAcpCredentialsForProvider } from "./antigravity-acp";

it("clearAntigravityAcpCredentialsForProvider removes both profile credentials and drone/antigravity", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "drone-agy-logout-"));
	try {
		const profileToken = join(
			agentDir,
			"antigravity-acp-provider",
			"gemini",
			"antigravity-acp",
			"acp_token.json",
		);
		const droneAgyFile = join(agentDir, "drone", "antigravity", "oauth_creds.json");
		await mkdir(dirname(profileToken), { recursive: true });
		await mkdir(dirname(droneAgyFile), { recursive: true });
		await writeFile(profileToken, JSON.stringify({ refresh_token: "p" }), "utf8");
		await writeFile(droneAgyFile, JSON.stringify({ refresh_token: "d" }), "utf8");

		await clearAntigravityAcpCredentialsForProvider(ANTIGRAVITY_ACP_PROVIDER_ID, agentDir);

		expect(existsSync(profileToken)).toBe(false);
		expect(existsSync(join(agentDir, "drone", "antigravity"))).toBe(false);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});
