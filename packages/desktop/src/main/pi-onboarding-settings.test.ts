import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonStore } from "@drone/backend";
import { afterEach, describe, expect, it, vi } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

vi.mock("electron", () => ({
	app: {
		getPath: () => tmpdir(),
	},
}));

afterEach(() => {
	delete process.env.PI_CODING_AGENT_DIR;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("pi-onboarding-settings JsonStore serialization", () => {
	it("serializes writes to settings.json with concurrent JsonStore updates without losing keys", async () => {
		const agentDir = makeTempDir("drone-onboard-agent-");
		const vaultDir = makeTempDir("drone-onboard-vault-");
		mkdirSync(vaultDir, { recursive: true });
		const settingsPath = join(agentDir, "settings.json");
		writeFileSync(settingsPath, JSON.stringify({ theme: "paper" }, null, 2), "utf8");
		process.env.PI_CODING_AGENT_DIR = agentDir;

		const { writeKnowledgeVaultConfig } = await import("./pi-onboarding-settings");
		const store = new JsonStore<Record<string, unknown>>({
			path: settingsPath,
			storageId: "agent-settings",
			defaultValue: () => ({}),
		});

		const tasks: Promise<unknown>[] = [];
		for (let i = 0; i < 12; i++) {
			tasks.push(
				store.update((draft) => {
					draft[`concurrent_${i}`] = i;
				}),
			);
			tasks.push(
				writeKnowledgeVaultConfig({
					vault: vaultDir,
					enabled: true,
					contactEmail: `user${i}@example.com`,
					suggestedEmail: null,
					profile: "hybrid",
					reviewMode: "automatic",
				}),
			);
		}
		await Promise.all(tasks);

		const saved = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
		expect(saved.theme).toBe("paper");
		expect((saved["pi-knowledge"] as Record<string, unknown>)?.dir).toBe(realpathSync.native(vaultDir));
		for (let i = 0; i < 12; i++) {
			expect(saved[`concurrent_${i}`]).toBe(i);
		}
	});
});
