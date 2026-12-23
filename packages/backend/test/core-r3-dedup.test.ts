import { existsSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import { foldPath } from "@gyoungwe/drone-contracts/permissions";
import { expect, it } from "vitest";
import {
	isLoopbackHost,
	isLoopbackHttpUrl,
	isLoopbackOrPrivateLanHost,
} from "../src/nsh-host/handlers/settings-guards";
import { usageSettings } from "../src/nsh-host/handlers/settings-usage";
import type { NshHostContext, UsageStatsReport } from "../src/nsh-host/types";
import { migrateMcpConfig } from "../src/session-engine/mcp-config";
import {
	trustedProjectMcpTarget,
	UNTRUSTED_PROJECT_MCP_ERROR,
	updateMcpJsonSync,
} from "../src/session-engine/mcp-json-store";

it("checks C0, DEL, C1, optional tab/newline, and optional Unicode line separators", () => {
	expect(hasControlChar("ok-text")).toBe(false);
	expect(hasControlChar("a\x00b")).toBe(true);
	expect(hasControlChar("a\x1fb")).toBe(true);
	expect(hasControlChar("a\x7fb")).toBe(true);
	expect(hasControlChar("a\x80b")).toBe(true);
	expect(hasControlChar("a\x9fb")).toBe(true);
	expect(hasControlChar("a\tb\nc\rd")).toBe(true);
	expect(hasControlChar("a\tb\nc\rd", { allowTabNewline: true })).toBe(false);
	expect(hasControlChar("a\x85b", { allowTabNewline: true })).toBe(true);
	expect(hasControlChar("a\u2028b")).toBe(false);
	expect(hasControlChar("a\u2028b", { includeLineSeparators: true })).toBe(true);
	expect(hasControlChar("a\u2029b", { allowTabNewline: true, includeLineSeparators: true })).toBe(true);
});

it("folds path case only on darwin and win32 with NFC normalization", () => {
	const nfd = "/Users/Cafe\u0301/Project";
	expect(foldPath(nfd, "darwin")).toBe("/users/caf\u00e9/project");
	expect(foldPath(nfd, "win32")).toBe("/users/caf\u00e9/project");
	expect(foldPath(nfd, "linux")).toBe(nfd);
});

it("validates canonical loopback and private LAN hosts without obfuscation bypasses", () => {
	expect(isLoopbackHost("127.0.0.1")).toBe(true);
	expect(isLoopbackHost("LOCALHOST")).toBe(true);
	expect(isLoopbackHost("[::1]")).toBe(true);
	expect(isLoopbackHost("0.0.0.0")).toBe(false);
	expect(isLoopbackHost("127.0.0.2")).toBe(false);

	const parse = (u: string) => new URL(u);
	expect(isLoopbackHttpUrl("http://127.0.0.1:8080/mcp", parse("http://127.0.0.1:8080/mcp"))).toBe(true);
	expect(isLoopbackHttpUrl("http://[::1]:8080/mcp", parse("http://[::1]:8080/mcp"))).toBe(true);
	expect(isLoopbackHttpUrl("http://0177.0.0.1:8080/mcp", parse("http://0177.0.0.1:8080/mcp"))).toBe(false);
	expect(isLoopbackHttpUrl("http://0x7f000001:8080/mcp", parse("http://0x7f000001:8080/mcp"))).toBe(false);
	expect(isLoopbackHttpUrl("http://[::ffff:127.0.0.1]/mcp", parse("http://[::ffff:127.0.0.1]/mcp"))).toBe(
		false,
	);

	expect(isLoopbackOrPrivateLanHost("192.168.1.5")).toBe(true);
	expect(isLoopbackOrPrivateLanHost("10.0.0.1")).toBe(true);
	expect(isLoopbackOrPrivateLanHost("172.16.0.1")).toBe(true);
	expect(isLoopbackOrPrivateLanHost("010.0.0.1")).toBe(false);
	expect(isLoopbackOrPrivateLanHost("0177.0.0.1")).toBe(false);
	expect(isLoopbackOrPrivateLanHost("169.254.169.254")).toBe(false);
	expect(isLoopbackOrPrivateLanHost("8.8.8.8")).toBe(false);
});

it("rejects symlinked .pi before migrateMcpConfig reads or backs up, and skips disk rewrite on no-op sync updates", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-mcp-sync-guard-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	const outsideDir = join(root, "outside");
	await Promise.all([
		mkdir(agentDir, { recursive: true }),
		mkdir(cwd, { recursive: true }),
		mkdir(outsideDir, { recursive: true }),
	]);
	await writeFile(
		join(outsideDir, "mcp.json"),
		JSON.stringify({ mcpServers: { leaked: { command: "node" } } }),
		"utf8",
	);
	symlinkSync(outsideDir, join(cwd, ".pi"));

	expect(() => migrateMcpConfig(agentDir, cwd)).toThrow(/symlink/i);
	expect(existsSync(join(agentDir, "drone", "mcp-migration"))).toBe(false);

	// No-op updateMcpJsonSync must not rewrite existing bytes on disk.
	const globalMcp = join(agentDir, "mcp.json");
	const originalRaw = '{"mcpServers":{"kept":{"command":"node","exposure":"direct"}}}';
	await writeFile(globalMcp, originalRaw, "utf8");
	updateMcpJsonSync({ scope: "global", agentDir }, () => undefined);
	expect(await readFile(globalMcp, "utf8")).toBe(originalRaw);
});

it("shares the .pi/mcp.json trust error helper", () => {
	expect(() => trustedProjectMcpTarget("/agent", "/proj", false)).toThrow(UNTRUSTED_PROJECT_MCP_ERROR);
	expect(trustedProjectMcpTarget("/agent", "/proj", true)).toEqual({
		scope: "project",
		agentDir: "/agent",
		cwd: "/proj",
		projectTrusted: true,
	});
});

it("delegates usage stats RPCs to bundled @gyoungwe/pi-core when available", async ({ onTestFinished }) => {
	const root = await mkdtemp(join(tmpdir(), "drone-usage-picore-"));
	const [agentDir, cwd] = [join(root, "agent"), join(root, "work")];
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const extModules = resolve(import.meta.dirname, "../../../extension-packages/node_modules");
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [extModules],
		emitEvent: () => undefined,
	};
	const handlers = usageSettings(ctx);
	const record = await handlers["settings.recordUsageEvent"]?.({ category: "skills", key: "alpha" });
	expect(record).toMatchObject({ ok: true, category: "skills", key: "alpha", count: 1 });
	const report = (await handlers["settings.getUsageStats"]?.({})) as UsageStatsReport;
	expect(report.totals.skills).toBe(1);
	const afterReset = (await handlers["settings.resetUsageStats"]?.({
		category: "skills",
	})) as UsageStatsReport;
	expect(afterReset.totals.skills).toBe(0);
});
