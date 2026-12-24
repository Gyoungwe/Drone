import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createNshRouter } from "../router";
import type { NshHostContext } from "../types";

it("persists requiresWriteApproval: true when installing agent-desktop from the connector catalog (P1-1)", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "nsh-agent-desktop-install-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "work");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	const ctx: NshHostContext = {
		backend: {
			sessions: {
				reloadMcpSessions: vi.fn(async () => undefined),
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
		},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		emitEvent: () => undefined,
	};
	const router = createNshRouter(ctx);
	await router.invoke("settings.installCatalogConnector", [
		{
			id: "agent-desktop",
			name: "agent-desktop",
			transport: "stdio",
			command: "npx",
			args: ["-y", "agent-desktop", "mcp"],
		},
	]);
	const mcpJson = JSON.parse(await readFile(join(agentDir, "mcp.json"), "utf8")) as {
		mcpServers: Record<string, { exposure?: string; requiresWriteApproval?: boolean }>;
	};
	expect(mcpJson.mcpServers["agent-desktop"]).toMatchObject({
		exposure: "deferred",
		requiresWriteApproval: true,
	});
});
