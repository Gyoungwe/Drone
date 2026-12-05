import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { McpService } from "../src/mcp/service";

describe("curated bioinformatics MCP presets", () => {
	it("writes curated bio preset commands and exposure modes into user mcp.json", async () => {
		const dir = await mkdtemp(join(tmpdir(), "drone-mcp-bio-preset-"));
		const homeDir = await mkdtemp(join(tmpdir(), "drone-mcp-bio-home-"));
		const service = new McpService({ agentDir: dir, homeDir });
		await service.addPreset("biomcp");
		await service.addPreset("tooluniverse");
		await service.addPreset("pubmed");
		await service.addPreset("jupyter");
		await service.addPreset("r-mcptools");
		await service.addPreset("galaxy");
		const written = JSON.parse(await readFile(join(dir, "mcp.json"), "utf8"));
		expect(written.mcpServers.biomcp).toEqual({
			command: "uvx",
			args: ["--from", "biomcp-cli==0.9.3", "biomcp", "serve"],
			exposure: "deferred",
		});
		expect(written.mcpServers.tooluniverse).toEqual({
			command: "uvx",
			args: ["--from", "tooluniverse==1.5.13", "tooluniverse-smcp-stdio", "--compact-mode"],
			exposure: "codemode",
		});
		expect(written.mcpServers.pubmed).toEqual({
			command: "npx",
			args: ["-y", "@cyanheads/pubmed-mcp-server@2.12.5"],
			exposure: "deferred",
		});
		expect(written.mcpServers.jupyter).toEqual({
			command: "uvx",
			args: ["jupyter-mcp-server==2.2.6"],
			exposure: "deferred",
		});
		expect(written.mcpServers["r-mcptools"]).toEqual({
			command: "Rscript",
			args: ["-e", "mcptools::mcp_server()"],
			exposure: "deferred",
		});
		expect(written.mcpServers.galaxy).toEqual({
			command: "uvx",
			args: ["galaxy-mcp==1.12.0"],
			exposure: "deferred",
		});
	});
});
