import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HttpsDownloadFetcher } from "../services/https-download";
import { installMcpManifest, parseMcpManifest, previewMcpManifest } from "./manifest";
import { McpService } from "./service";

const roots: string[] = [];
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const STDIO = JSON.stringify({ name: "docs", command: "npx", args: ["-y", "@example/docs-mcp@1.2.3"] });
const URL_MANIFEST = "https://example.test/docs.json";

function host(body: string) {
	const agentDir = mkdtempSync(join(tmpdir(), "drone-mcp-manifest-"));
	roots.push(agentDir);
	const reloads: (string | undefined)[] = [];
	const mcp = new McpService({
		agentDir,
		homeDir: join(agentDir, "home"),
		onServerEnabled: async (cwd) => {
			reloads.push(cwd);
		},
	});
	const fetcher: HttpsDownloadFetcher = async (url) =>
		url === URL_MANIFEST ? new Response(body) : new Response("missing", { status: 404 });
	return { agentDir, mcp, reloads, options: { mcp, agentDir, fetcher } };
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

describe("parseMcpManifest", () => {
	it("accepts the flat and single-entry mcpServers forms", () => {
		expect(parseMcpManifest(STDIO)).toEqual({
			name: "docs",
			transport: "stdio",
			command: "npx",
			args: ["-y", "@example/docs-mcp@1.2.3"],
		});
		const http = parseMcpManifest(
			JSON.stringify({
				mcpServers: { remote: { url: "https://mcp.example.test/sse", description: "Remote" } },
			}),
		);
		expect(http).toEqual({
			name: "remote",
			description: "Remote",
			transport: "http",
			url: "https://mcp.example.test/sse",
		});
		const withProtocol = parseMcpManifest(
			JSON.stringify({
				mcpServers: {
					modern: { url: "https://mcp.example.test/v2", protocol: "2026-07-28" },
				},
			}),
		);
		expect(withProtocol).toEqual({
			name: "modern",
			transport: "http",
			url: "https://mcp.example.test/v2",
			protocol: "2026-07-28",
		});
	});

	it("rejects credentials, ambiguity and unsafe values at the boundary", () => {
		expect(() => parseMcpManifest(JSON.stringify({ name: "a", command: "x", env: { KEY: "v" } }))).toThrow(
			/not accepted from a URL/u,
		);
		expect(() =>
			parseMcpManifest(JSON.stringify({ name: "a", command: "x", url: "https://a.test" })),
		).toThrow(/exactly one of command or url/u);
		expect(() => parseMcpManifest(JSON.stringify({ name: "a", url: "http://a.test" }))).toThrow(/https/u);
		expect(() => parseMcpManifest(JSON.stringify({ name: "a", command: "rm -rf /" }))).toThrow(
			/one executable/u,
		);
		expect(() => parseMcpManifest(JSON.stringify({ name: "../a", command: "x" }))).toThrow(/name/u);
		expect(() =>
			parseMcpManifest(JSON.stringify({ mcpServers: { a: { command: "x" }, b: { command: "y" } } })),
		).toThrow(/exactly one server/u);
		expect(() => parseMcpManifest(JSON.stringify({ name: "a", command: "x", cwd: "/" }))).toThrow(
			/not supported/u,
		);
		expect(() =>
			parseMcpManifest(JSON.stringify({ name: "a", url: "https://a.test", protocol: "2024-11-05" })),
		).toThrow(/protocol/u);
		expect(() => parseMcpManifest("not json")).toThrow(/valid JSON/u);
	});
});

describe("MCP manifest install", () => {
	it("previews without writing, then installs only the confirmed bytes and reads back", async () => {
		const { agentDir, reloads, options } = host(STDIO);
		const preview = await previewMcpManifest(URL_MANIFEST, options);
		expect(preview).toMatchObject({ sha256: sha(STDIO), conflict: false, server: { name: "docs" } });
		await expect(readFile(join(agentDir, "mcp.json"), "utf8")).rejects.toThrow(/ENOENT/u);

		const receipt = await installMcpManifest(URL_MANIFEST, preview.sha256, options);
		expect(receipt.configPath).toBe(join(agentDir, "mcp.json"));
		expect(receipt.config.servers).toContainEqual(
			expect.objectContaining({ name: "docs", command: "npx", disabled: false, scope: "user" }),
		);
		const written = JSON.parse(await readFile(join(agentDir, "mcp.json"), "utf8"));
		expect(written.mcpServers.docs).toEqual({ command: "npx", args: ["-y", "@example/docs-mcp@1.2.3"] });
		expect(reloads).toEqual([undefined]);
	});

	it("refuses changed bytes and never overwrites an existing server", async () => {
		const { agentDir, options } = host(STDIO);
		await expect(installMcpManifest(URL_MANIFEST, "0".repeat(64), options)).rejects.toThrow(/changed since/u);
		await mkdir(agentDir, { recursive: true });
		const existing = { mcpServers: { docs: { command: "node", args: ["mine.js"] } } };
		await writeFile(join(agentDir, "mcp.json"), JSON.stringify(existing));
		const preview = await previewMcpManifest(URL_MANIFEST, options);
		expect(preview.conflict).toBe(true);
		await expect(installMcpManifest(URL_MANIFEST, preview.sha256, options)).rejects.toThrow(
			/already configured/u,
		);
		expect(JSON.parse(await readFile(join(agentDir, "mcp.json"), "utf8"))).toEqual(existing);
	});

	it("does not replace a corrupted mcp.json", async () => {
		const { agentDir, options, mcp } = host(STDIO);
		const corrupt = "{ not json";
		await writeFile(join(agentDir, "mcp.json"), corrupt);
		const install = installMcpManifest(URL_MANIFEST, sha(STDIO), {
			...options,
			mcp: {
				getConfig: async () => ({ path: "", cwd: null, servers: [] }),
				setServerEnabled: mcp.setServerEnabled,
			},
		});
		await expect(install).rejects.toThrow();
		expect(await readFile(join(agentDir, "mcp.json"), "utf8")).toBe(corrupt);
	});
});
