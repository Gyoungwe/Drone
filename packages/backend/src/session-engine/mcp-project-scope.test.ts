import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNshRouter } from "../nsh-host/router";
import type { McpStatusSnapshot, NshHostContext } from "../nsh-host/types";
import { readBuiltinMcpState } from "./extension-inventory";
import { builtinMcp, ensureBuiltinMcpEnabled, hasThirdPartyMcpExtension } from "./mcp-config";
import { mcpConnectionOptions, mcpSettings, runtimeProviderToken, sanitizeMcpError } from "./mcp-settings";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function fixture(trusted: boolean) {
	const root = mkdtempSync(join(tmpdir(), "drone-mcp-scope-"));
	dirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(agentDir, "mcp.json"),
		json({ mcpServers: { shared: { url: "https://global.example/mcp", exposure: "deferred" } } }),
	);
	writeFileSync(
		join(cwd, ".pi", "mcp.json"),
		json({
			mcpServers: {
				shared: { enabled: false },
				local: { command: "./server.mjs", exposure: "deferred" },
			},
		}),
	);
	const projectTrust = Object.assign(Object.create(null), { read: () => ({ trusted }) });
	const ctx: NshHostContext = {
		backend: { projectTrust },
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		emitEvent: () => undefined,
	};
	return { ctx, agentDir, cwd, router: createNshRouter(ctx) };
}

type Row = {
	id: string;
	enabled: boolean;
	scope?: string;
	overriddenByProject?: boolean;
	builtinMcpEnabled?: boolean;
};
const mcpOnly = (rows: unknown) => (rows as Row[]).filter((row) => !row.id.startsWith("acp:"));

describe("builtin MCP replacement (E3/M4)", () => {
	it("is replaceable like Pi's own builtin", () => {
		expect(builtinMcp).toMatchObject({ name: "mcp", builtin: true, replaceable: true });
	});

	it("sees a third-party MCP extension configured only in the project", () => {
		const { agentDir, cwd } = fixture(true);
		writeFileSync(join(cwd, ".pi", "settings.json"), json({ packages: ["npm:pi-mcp-adapter"] }));
		expect(hasThirdPartyMcpExtension(agentDir, {})).toBe(false);
		expect(hasThirdPartyMcpExtension(agentDir, {}, cwd)).toBe(true);
	});
});

describe("settings.listIntegrations(cwd) (M1/M2)", () => {
	it("shows a trusted project's servers and overrides with their scope", async () => {
		const { router, cwd } = fixture(true);
		const rows = mcpOnly(await router.invoke("settings.listIntegrations", [cwd]));
		expect(rows).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "shared", enabled: false, scope: "global", overriddenByProject: true }),
				expect.objectContaining({ id: "local", scope: "project", builtinMcpEnabled: true }),
			]),
		);
		// Without a cwd the old global-only view stays.
		expect(
			mcpOnly(await router.invoke("settings.listIntegrations", [])).map((r) => [r.id, r.enabled]),
		).toEqual([["shared", true]]);
	});

	it("keeps an untrusted project's .pi/mcp.json out", async () => {
		const { router, cwd } = fixture(false);
		const rows = mcpOnly(await router.invoke("settings.listIntegrations", [cwd]));
		expect(rows.map((row) => [row.id, row.enabled])).toEqual([["shared", true]]);
	});

	it("reports -builtin:mcp and where it comes from", async () => {
		const { router, agentDir, cwd } = fixture(true);
		writeFileSync(join(agentDir, "settings.json"), json({ extensions: ["-builtin:mcp"] }));
		const status = (await router.invoke("settings.getMcpStatus", [cwd])) as McpStatusSnapshot;
		expect(status).toMatchObject({
			builtinMcpEnabled: false,
			builtinMcpDisabledBy: "global",
			projectTrusted: true,
		});
		expect(mcpOnly(await router.invoke("settings.listIntegrations", [cwd]))[0]?.builtinMcpEnabled).toBe(
			false,
		);
		writeFileSync(join(cwd, ".pi", "settings.json"), json({ extensions: ["+builtin:mcp"] }));
		expect(readBuiltinMcpState({ cwd, agentDir, projectTrusted: true })).toEqual({ enabled: true });
		expect(readBuiltinMcpState({ cwd, agentDir, projectTrusted: false })).toMatchObject({ enabled: false });
		const healed = (await router.invoke("settings.enableBuiltinMcp", [])) as McpStatusSnapshot;
		expect(healed.builtinMcpEnabled).toBe(true);
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))).toEqual({});
	});

	it("toggles a project override in the project's mcp.json, never the global file", async () => {
		const { router, agentDir, cwd } = fixture(true);
		const globalBefore = readFileSync(join(agentDir, "mcp.json"), "utf8");
		const row = (await router.invoke("settings.toggleIntegration", ["shared", true, cwd])) as Row;
		expect(row).toMatchObject({ id: "shared", enabled: true, overriddenByProject: true });
		expect(readFileSync(join(agentDir, "mcp.json"), "utf8")).toBe(globalBefore);
		const project = JSON.parse(readFileSync(join(cwd, ".pi", "mcp.json"), "utf8"));
		expect(project.mcpServers.shared).toEqual({ enabled: true });
		await expect(router.invoke("settings.removeMcpServer", ["local"])).rejects.toThrow();
		await expect(
			router.invoke("settings.updateMcpServer", ["local", { exposure: "direct" }]),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(readFileSync(join(agentDir, "mcp.json"), "utf8")).toBe(globalBefore);
	});
});

describe("MCP project isolation & fail-closed red-team checks", () => {
	it("keeps project list/status read-only, ignores untrusted .pi/settings.json on toggle, and blocks symlinked .pi/mcp.json", async () => {
		const { router, agentDir, cwd } = fixture(false);
		writeFileSync(join(agentDir, "settings.json"), json({ extensions: ["!builtin:mcp"] }));
		writeFileSync(join(cwd, ".pi", "settings.json"), json({ packages: ["npm:pi-mcp-adapter"] }));
		const globalMcpBefore = readFileSync(join(agentDir, "mcp.json"), "utf8");
		const globalSettingsBefore = readFileSync(join(agentDir, "settings.json"), "utf8");
		await router.invoke("settings.listIntegrations", [cwd]);
		await router.invoke("settings.getMcpStatus", [cwd]);
		expect(existsSync(join(agentDir, "drone", "mcp-migration"))).toBe(false);
		expect(readFileSync(join(agentDir, "mcp.json"), "utf8")).toBe(globalMcpBefore);
		expect(readFileSync(join(agentDir, "settings.json"), "utf8")).toBe(globalSettingsBefore);
		// Enabling a global server with an untrusted cwd must ignore untrusted .pi/settings.json and heal !builtin:mcp.
		await router.invoke("settings.toggleIntegration", ["shared", true, cwd]);
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))).toEqual({});
		expect(ensureBuiltinMcpEnabled(agentDir)).toBe(false);

		// A symlinked project .pi/mcp.json pointing to global mcp.json must never overwrite the global file.
		const trusted = fixture(true);
		const trustedGlobalBefore = readFileSync(join(trusted.agentDir, "mcp.json"), "utf8");
		rmSync(join(trusted.cwd, ".pi", "mcp.json"));
		symlinkSync(join(trusted.agentDir, "mcp.json"), join(trusted.cwd, ".pi", "mcp.json"));
		await expect(
			trusted.router.invoke("settings.toggleIntegration", ["shared", false, trusted.cwd]),
		).rejects.toThrow(/symlink/i);
		expect(readFileSync(join(trusted.agentDir, "mcp.json"), "utf8")).toBe(trustedGlobalBefore);
	});
});

describe("MCP toggle refuses a symlinked project .pi directory (H1)", () => {
	const projectOverride = json({ mcpServers: { shared: { enabled: false } } });
	const linkPi = (cwd: string, target: string) => {
		rmSync(join(cwd, ".pi"), { recursive: true, force: true });
		symlinkSync(target, join(cwd, ".pi"), "junction");
	};

	it("rejects <cwd>/.pi -> agentDir and leaves the global mcp.json bytes unchanged", async () => {
		const { agentDir, cwd } = fixture(true);
		const global = { shared: { url: "https://global.example/mcp", exposure: "deferred", enabled: false } };
		writeFileSync(join(agentDir, "mcp.json"), json({ mcpServers: global }));
		const before = readFileSync(join(agentDir, "mcp.json"));
		linkPi(cwd, agentDir);
		expect(() => mcpSettings(agentDir, { cwd, projectTrusted: true }).toggle("shared", true)).toThrow(
			/symlink|agent directory|escapes/i,
		);
		expect(readFileSync(join(agentDir, "mcp.json")).equals(before)).toBe(true);
	});

	it("rejects <cwd>/.pi -> an outside directory and leaves that mcp.json bytes unchanged", async () => {
		const { agentDir, cwd } = fixture(true);
		const outside = mkdtempSync(join(tmpdir(), "drone-mcp-outside-"));
		dirs.push(outside);
		writeFileSync(join(outside, "mcp.json"), projectOverride);
		const before = readFileSync(join(outside, "mcp.json"));
		const globalBefore = readFileSync(join(agentDir, "mcp.json"));
		linkPi(cwd, outside);
		expect(() => mcpSettings(agentDir, { cwd, projectTrusted: true }).toggle("shared", true)).toThrow(
			/symlink|escapes/i,
		);
		expect(readFileSync(join(outside, "mcp.json")).equals(before)).toBe(true);
		expect(readFileSync(join(agentDir, "mcp.json")).equals(globalBefore)).toBe(true);
	});
});

describe("test connection matches the runtime (M3)", () => {
	it("passes the project cwd and the provider token lookup", async () => {
		const { agentDir, cwd } = fixture(true);
		const providerToken = vi.fn(async () => "secret");
		const scope = { cwd, projectTrusted: true, providerToken };
		const entry = mcpSettings(agentDir, scope)
			.list()
			.find((server) => server.name === "local");
		if (!entry) throw Error("project server missing");
		const options = mcpConnectionOptions(agentDir, entry, "creds", scope);
		expect(options).toMatchObject({ cwd, credentials: "creds", providerToken });
		expect(mcpConnectionOptions(agentDir, entry, "creds")).toMatchObject({ cwd: agentDir });
		expect(mcpConnectionOptions(agentDir, entry, "creds")).not.toHaveProperty("providerToken");
	});

	it("reads the token from the session ModelRuntime, hides failures, and scrubs opaque tokens from errors", async () => {
		const getAuth = vi.fn(async (provider: string) =>
			provider === "github"
				? { auth: { apiKey: "opaque-provider-secret-987654" } }
				: Promise.reject(Error("no auth")),
		);
		const lookup = runtimeProviderToken(async () => ({ getAuth }) as never);
		expect(await lookup("github")).toBe("opaque-provider-secret-987654");
		expect(await lookup("other")).toBeUndefined();
		const broken = runtimeProviderToken(async () => {
			throw Error("runtime unavailable");
		});
		expect(await broken("github")).toBeUndefined();
		const sanitized = sanitizeMcpError(Error("Upstream rejected opaque-provider-secret-987654"), [
			"opaque-provider-secret-987654",
		]);
		expect(sanitized.message).not.toContain("opaque-provider-secret-987654");
	});
});
