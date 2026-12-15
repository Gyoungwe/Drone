import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpServerRefreshResult } from "../types";
import { addMcpServerStructured, updateMcpServerStructured } from "./acp-detect";
import { createMcpActionHandlers } from "./settings-mcp-actions";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("MCP server exposure and refreshMcpServer", () => {
	it("supports server-level codemode, deferred, and hidden exposure modes", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "mcp-exp-"));
		tempDirs.push(agentDir);
		const created = await addMcpServerStructured(agentDir, {
			name: "pubmed",
			transport: "https",
			url: "https://mcp.pubmed.example/sse",
			exposure: "codemode",
		});
		expect(created.exposure).toBe("codemode");

		const updatedHidden = await updateMcpServerStructured(agentDir, "pubmed", { exposure: "hidden" });
		expect(updatedHidden.exposure).toBe("hidden");
		expect(updatedHidden.detail).toContain("hidden");

		const updatedDeferred = await updateMcpServerStructured(agentDir, "pubmed", { exposure: "deferred" });
		expect(updatedDeferred.exposure).toBe("deferred");
	});

	it("refreshes an enabled MCP server, returns tool descriptions, and handles errors cleanly", async () => {
		const reload = vi.fn(async () => undefined);
		const tools = vi.fn(async (name: string) => {
			if (name === "broken") throw new Error("Connection refused");
			return [
				{ name: "search_papers", exposure: "codemode", description: "Search biomedical literature" },
				{ name: "fetch_abstract", exposure: "deferred", description: "Fetch abstract by PMID" },
			];
		});
		const handlers = createMcpActionHandlers({
			list: () =>
				[
					{
						name: "pubmed",
						config: { url: "https://mcp.pubmed.example", exposure: "codemode", enabled: true },
					},
					{ name: "disabled_srv", config: { url: "https://mcp.off.example", enabled: false } },
					{ name: "broken", config: { url: "https://mcp.broken.example", enabled: true } },
				] as unknown as ReturnType<
					typeof import("../../session-engine/mcp-settings").mcpSettings
				>["list"] extends () => infer R
					? R
					: never,
			tools,
			reload,
		});

		const okRes = (await handlers["settings.refreshMcpServer"]?.({
			name: "pubmed",
		})) as McpServerRefreshResult;
		expect(okRes.ok).toBe(true);
		expect(okRes.name).toBe("pubmed");
		expect(okRes.toolCount).toBe(2);
		expect(okRes.tools[0]?.description).toBe("Search biomedical literature");
		expect(typeof okRes.latencyMs).toBe("number");
		expect(reload).toHaveBeenCalledTimes(1);

		const offRes = (await handlers["settings.refreshMcpServer"]?.({
			name: "disabled_srv",
		})) as McpServerRefreshResult;
		expect(offRes.ok).toBe(false);
		expect(offRes.error).toMatch(/disabled/iu);

		const errRes = (await handlers["settings.refreshMcpServer"]?.({
			name: "broken",
		})) as McpServerRefreshResult;
		expect(errRes.ok).toBe(false);
		expect(errRes.toolCount).toBe(0);
		expect(errRes.error).toContain("Connection refused");

		const missingRes = (await handlers["settings.refreshMcpServer"]?.({
			name: "ghost",
		})) as McpServerRefreshResult;
		expect(missingRes.ok).toBe(false);
		expect(missingRes.error).toContain("Unknown MCP server");
	});
});
