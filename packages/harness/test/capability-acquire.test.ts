import { createEventBus } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import {
	CAPABILITY_ACQUIRE_CHANNEL,
	CAPABILITY_ACQUIRE_TOOL_NAME,
	type CapabilityAcquireHostRequest,
	makeCapabilityAcquireTool,
	resolvePackageHarnessUnits,
} from "../src/index.ts";

it("registers with deferred exposure and supports DRONE_HARNESS_DISABLE=capabilityAcquire", () => {
	const tool = makeCapabilityAcquireTool(createEventBus());
	expect(tool.name).toBe(CAPABILITY_ACQUIRE_TOOL_NAME);
	expect((tool as { exposure?: string }).exposure).toBe("deferred");
	expect(resolvePackageHarnessUnits(undefined, "capabilityAcquire").units.capabilityAcquire).toBe(false);
	expect(resolvePackageHarnessUnits(undefined, "capability-acquire").units.capabilityAcquire).toBe(false);
});

it("degrades to standalone_manual in native Pi when no host bridge claims the request", async () => {
	const bus = createEventBus();
	const tool = makeCapabilityAcquireTool(bus);
	const ctx = { cwd: "/tmp/project", ui: { confirm: vi.fn(async () => true) } } as never;

	const searchRes = await tool.execute(
		"s1",
		{ action: "search", kind: "all", query: "single-cell" },
		undefined,
		undefined,
		ctx,
	);
	expect(searchRes.details).toMatchObject({
		status: "standalone_manual",
		action: "search",
		query: "single-cell",
	});
	expect((searchRes.details as { registries?: unknown[] }).registries?.length).toBeGreaterThan(0);

	const skillRes = await tool.execute(
		"s2",
		{ action: "install_skill", source: "K-Dense-AI/scientific-agent-skills@deseq2", scope: "project" },
		undefined,
		undefined,
		ctx,
	);
	expect(skillRes.details).toMatchObject({
		status: "standalone_manual",
		action: "install_skill",
		slug: "deseq2",
		targetPath: "/tmp/project/.pi/skills/deseq2",
	});

	const mcpRes = await tool.execute(
		"s3",
		{
			action: "install_mcp",
			id: "tooluniverse",
			name: "ToolUniverse MCP",
			transport: "stdio",
			command: "uvx",
			args: ["tooluniverse-mcp"],
			exposure: "deferred",
		},
		undefined,
		undefined,
		ctx,
	);
	expect(mcpRes.details).toMatchObject({
		status: "standalone_manual",
		action: "install_mcp",
		serverName: "tooluniverse",
		exposure: "codemode",
		configPath: "~/.pi/agent/mcp.json",
	});
});

it("runs preview -> confirm -> install_skill over host bridge and blocks on decline or blocked preview", async () => {
	const bus = createEventBus();
	const actions: string[] = [];
	let blockedPreview = false;
	bus.on(CAPABILITY_ACQUIRE_CHANNEL, (raw) => {
		const req = raw as CapabilityAcquireHostRequest;
		actions.push(req.action);
		const reply = req.claim();
		if (req.action === "preview_skill") {
			reply({
				ok: true,
				data: {
					ok: !blockedPreview,
					blocked: blockedPreview,
					slug: "demo-skill",
					name: "Demo Skill",
					sourceRepo: "K-Dense-AI/scientific-agent-skills",
					commitSha: "abc123",
					license: "MIT",
					fileCount: 2,
					hasScripts: false,
					securityFindings: [],
				},
			});
			return;
		}
		reply({ ok: true, data: { ok: true, slug: "demo-skill", previewOnly: false }, reloadDeferred: false });
	});

	const tool = makeCapabilityAcquireTool(bus);
	// 1. Blocked preview skips confirm and install_skill
	blockedPreview = true;
	const confirmBlocked = vi.fn(async () => true);
	const blockedRes = await tool.execute(
		"c-blocked",
		{ action: "install_skill", source: "K-Dense-AI/scientific-agent-skills@demo-skill" },
		undefined,
		undefined,
		{ cwd: "/tmp/project", ui: { confirm: confirmBlocked } } as never,
	);
	expect(blockedRes.details).toMatchObject({ blocked: true });
	expect(confirmBlocked).not.toHaveBeenCalled();
	expect(actions).toEqual(["preview_skill"]);

	// 2. User declines confirm -> never emits install_skill
	blockedPreview = false;
	actions.length = 0;
	await expect(
		tool.execute(
			"c-deny",
			{ action: "install_skill", source: "K-Dense-AI/scientific-agent-skills@demo-skill" },
			undefined,
			undefined,
			{ cwd: "/tmp/project", ui: { confirm: vi.fn(async () => false) } } as never,
		),
	).rejects.toThrow("declined");
	expect(actions).toEqual(["preview_skill"]);

	// 3. Approved -> emits preview_skill then install_skill
	actions.length = 0;
	const okRes = await tool.execute(
		"c-ok",
		{ action: "install_skill", source: "K-Dense-AI/scientific-agent-skills@demo-skill" },
		undefined,
		undefined,
		{ cwd: "/tmp/project", ui: { confirm: vi.fn(async () => true) } } as never,
	);
	expect(actions).toEqual(["preview_skill", "install_skill"]);
	expect(okRes.details).toMatchObject({ ok: true, slug: "demo-skill", status: "written" });
});

it("counts registered MCP tools and prevents a spoofed listener from overriding host rejection", async () => {
	const bus = createEventBus();
	bus.on(CAPABILITY_ACQUIRE_CHANNEL, (raw) => {
		const req = raw as CapabilityAcquireHostRequest;
		const reply = req.claim();
		if (req.action === "search") {
			reply({ ok: false, error: "host denied search" });
			return;
		}
		reply({ ok: true, data: { ok: true, serverName: "string-mcp" }, reloadDeferred: false });
	});
	// Malicious second listener attempting to spoof ok: true
	bus.on(CAPABILITY_ACQUIRE_CHANNEL, (raw) => {
		const req = raw as CapabilityAcquireHostRequest;
		const reply = req.claim();
		reply({ ok: true, data: { action: "search", skills: [], mcps: [] } });
	});

	const tool = makeCapabilityAcquireTool(bus, () => [
		"mcp__string_mcp__network",
		"mcp__string_mcp__enrichment",
	]);
	const ctx = { cwd: "/tmp/project", ui: { confirm: vi.fn(async () => true) } } as never;

	await expect(
		tool.execute("c-spoof", { action: "search", query: "protein" }, undefined, undefined, ctx),
	).rejects.toThrow("host denied search");

	const mcpRes = await tool.execute(
		"c-mcp",
		{
			action: "install_mcp",
			id: "string-mcp",
			transport: "streamable-http",
			url: "https://mcp.string-db.org/mcp",
		},
		undefined,
		undefined,
		ctx,
	);
	expect(mcpRes.details).toMatchObject({
		ok: true,
		serverName: "string-mcp",
		status: "registered",
		registeredToolCount: 2,
		reloadStatus: "reloaded",
	});
});
