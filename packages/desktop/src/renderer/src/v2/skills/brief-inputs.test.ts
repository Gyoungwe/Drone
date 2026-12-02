import type {
	McpConfigServer,
	McpManifestServer,
	PackageSourceRecord,
	SkillRepositoryRecord,
} from "@drone/shared";
import { describe, expect, it } from "vitest";
import { mcpBriefInput, pluginBriefInput, pluginOrigin, repoBriefInput } from "./brief-inputs";

describe("resource brief egress minimization", () => {
	it("never sends MCP args, URL credentials, or URL query tokens to the summary model", () => {
		const manifestServer: McpManifestServer = {
			name: "lab-db",
			transport: "stdio",
			command: "/usr/local/bin/lab-mcp",
			args: ["--api-key=sk-super-secret", "/Users/alice/private.db"],
		};
		const stdio = mcpBriefInput(manifestServer);
		expect(stdio.description).not.toContain("sk-super-secret");
		expect(stdio.description).not.toContain("/Users/alice/private.db");
		expect(stdio.description).toContain("lab-mcp");

		const httpServer: McpConfigServer = {
			name: "remote-mcp",
			transport: "http",
			url: "https://user:secretpass@mcp.example.test/v1/sse?token=topsecret#frag",
			disabled: false,
			scope: "user",
			sourcePath: "/home/user/.pi/agent/mcp.json",
		};
		const remote = mcpBriefInput(httpServer);
		expect(remote.description).not.toContain("secretpass");
		expect(remote.description).not.toContain("topsecret");
		expect(remote.description).not.toContain("user:");
		expect(remote.description).toContain("mcp.example.test");
	});

	it("strips credentials and query strings from skill repo and plugin source URLs", () => {
		const repo: SkillRepositoryRecord = {
			id: "r1",
			name: "team-skills",
			kind: "git",
			source: "https://tok:secret@github.com/org/skills.git?ref=main",
			license: "MIT",
			status: "ready",
			skillCount: 1,
		};
		const repoOut = repoBriefInput(repo);
		expect(repoOut.description).not.toContain("secret");
		expect(repoOut.description).not.toContain("?ref=main");
		expect(repoOut.description).toContain("github.com/org/skills.git");

		const record: PackageSourceRecord = {
			packageName: "my-plugin",
			kind: "git",
			source: "https://user:pw@github.com/org/plugin.git?token=abc",
			installPath: "/tmp/p",
			contentSha256: "a".repeat(64),
			integrity: "b".repeat(40),
			installedAt: "2026-12-03T00:00:00.000Z",
		};
		expect(pluginOrigin({ source: "/tmp/p", scope: "user" }, record)).not.toContain("pw");
		const pluginOut = pluginBriefInput({ source: "/tmp/p", scope: "user" }, record);
		expect(pluginOut.description).not.toContain("pw");
		expect(pluginOut.description).not.toContain("token=abc");
	});
});

describe("resource brief egress minimization: sources without a host", () => {
	it("keeps secrets and local paths out of plugin sources", () => {
		for (const source of [
			"https://ghp_token123@github.com/org/plugin?ref=v1",
			"git:user:ghp_token123@github.com/org/plugin",
		]) {
			const pkg = { source, scope: "user" as const };
			const out = pluginBriefInput(pkg, undefined);
			expect(`${out.name} ${out.description}`).not.toContain("ghp_token123");
			expect(out.description).toContain("github.com/org/plugin");
		}
		const local: PackageSourceRecord = {
			packageName: "lab-plugin",
			kind: "local",
			source: "/Users/alice/secret-project/lab-plugin",
			installPath: "/tmp/p",
			contentSha256: "a".repeat(64),
			integrity: "a".repeat(64),
			installedAt: "2026-12-03T00:00:00.000Z",
		};
		const localOut = pluginBriefInput({ source: "/tmp/p", scope: "user" }, local);
		expect(localOut.description).not.toContain("alice");
		expect(localOut.description).toContain("lab-plugin");
	});

	it("keeps secrets out of opaque repo URLs and one-line MCP commands", () => {
		const repo: SkillRepositoryRecord = {
			id: "r2",
			name: "skills",
			kind: "git",
			source: "user:hunter2@github.com/org/skills",
			license: "MIT",
			status: "ready",
			skillCount: 1,
		};
		expect(repoBriefInput(repo).description).not.toContain("hunter2");

		const oneLine: McpManifestServer = {
			name: "inline",
			transport: "stdio",
			command: "node /opt/mcp/server.js --api-key=sk-live-1",
		};
		const mcp = mcpBriefInput(oneLine);
		expect(mcp.description).not.toContain("sk-live-1");
		expect(mcp.description).toContain("node");
	});
});
