import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createBackend } from "./create-backend";

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

describe("createBackend zero-domain boot", () => {
	it("boots without a knowledge plugin while explicit knowledge operations stay fail-closed", async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-zero-knowledge-boot-"));
		const previousKnowledgeDir = process.env.DRONE_KNOWLEDGE_DIR;
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.DRONE_KNOWLEDGE_DIR = join(root, "knowledge");
		process.env.PI_CODING_AGENT_DIR = join(root, "agent");
		const services = createBackend({ projectTrust: false, permissionGates: false });
		try {
			await expect(services.sessions.init()).resolves.toBeUndefined();
			await expect(services.knowledge.connect()).resolves.toBeUndefined();
			const unsub = services.knowledge.subscribe(() => undefined);
			expect(() => unsub()).not.toThrow();
			await expect(services.knowledge.overview({ cwd: "/tmp/no-knowledge-plugin" })).rejects.toThrow(
				"is unavailable: install the knowledge plugin",
			);
			await expect(services.knowledge.notify("x")).rejects.toThrow(
				"is unavailable: install the knowledge plugin",
			);
		} finally {
			await services.dispose();
			restoreEnv("DRONE_KNOWLEDGE_DIR", previousKnowledgeDir);
			restoreEnv("PI_CODING_AGENT_DIR", previousAgentDir);
			await rm(root, { recursive: true, force: true });
		}
	});
});
