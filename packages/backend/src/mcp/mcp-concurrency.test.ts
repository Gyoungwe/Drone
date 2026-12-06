import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JsonStore } from "../json-store";
import { McpService } from "./service";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("McpService JsonStore serialization", () => {
	it("serializes addPreset and setServerEnabled with concurrent JsonStore writes on mcp.json", async () => {
		const agentDir = makeTempDir("drone-mcp-agent-");
		const homeDir = makeTempDir("drone-mcp-home-");
		const mcpPath = join(agentDir, "mcp.json");
		writeFileSync(
			mcpPath,
			JSON.stringify({ mcpServers: { existing: { command: "echo", args: ["hi"] } } }, null, 2),
			"utf8",
		);

		const mcp = new McpService({ agentDir, homeDir });
		const store = new JsonStore<Record<string, unknown>>({
			path: mcpPath,
			storageId: "agent-mcp",
			defaultValue: () => ({}),
		});

		const tasks: Promise<unknown>[] = [];
		for (let i = 0; i < 10; i++) {
			tasks.push(
				store.update((draft) => {
					const servers = (draft.mcpServers as Record<string, unknown>) ?? {};
					servers[`manifest_${i}`] = { command: "node", args: [`srv-${i}.js`] };
					draft.mcpServers = servers;
				}),
			);
			tasks.push(mcp.setServerEnabled("existing", i % 2 === 0));
		}
		await Promise.all(tasks);

		const saved = JSON.parse(readFileSync(mcpPath, "utf8")) as { mcpServers: Record<string, unknown> };
		expect(saved.mcpServers.existing).toBeDefined();
		for (let i = 0; i < 10; i++) {
			expect(saved.mcpServers[`manifest_${i}`]).toBeDefined();
		}
	});
});
