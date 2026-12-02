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
		const origin = pluginOrigin({ source: "/tmp/p", scope: "user" }, record);
		const pluginOut = pluginBriefInput({ source: "/tmp/p", scope: "user" }, record, origin);
		expect(pluginOut.description).not.toContain("pw");
		expect(pluginOut.description).not.toContain("token=abc");
	});
});
