import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extensionFilter } from "../extension-state";
import { createNshRouter } from "../router";
import type { DiscoveredExtensionEntry, NshHostContext } from "../types";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const EXT = "export default function (pi) { pi.registerCommand('x', { handler: async () => {} }); }\n";

/** A ProjectTrustService stand-in that answers one fixed decision. */
function fakeTrust(trusted: boolean): NonNullable<NshHostContext["backend"]["projectTrust"]> {
	return Object.assign(Object.create(null), { read: () => ({ trusted }) });
}

function fixture(trusted: boolean) {
	const root = mkdtempSync(join(tmpdir(), "drone-ext-discovery-"));
	dirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
	const orca = join(agentDir, "extensions", "orca-agent-status.ts");
	writeFileSync(orca, EXT);
	writeFileSync(join(cwd, ".pi", "extensions", "project-tool.ts"), EXT);
	// Configured but not installed: listing must never install it.
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:not-installed-pkg"] }));
	const projectTrust = fakeTrust(trusted);
	const ctx: NshHostContext = {
		backend: { projectTrust },
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		emitEvent: () => undefined,
	};
	return { ctx, agentDir, cwd, orca, router: createNshRouter(ctx) };
}

type Listed = { builtin: unknown[]; local: Array<{ id: string }>; discovered: DiscoveredExtensionEntry[] };

describe("settings.listExtensions (Item #544 E1/E2)", () => {
	it("lists ~/.pi/agent/extensions/orca-*.ts and the trusted project's extensions without installing", async () => {
		const { router, orca, agentDir, cwd } = fixture(true);
		const settingsBefore = readFileSync(join(agentDir, "settings.json"), "utf8");
		const listed = (await router.invoke("settings.listExtensions", [cwd])) as Listed;
		const byLabel = new Map(listed.discovered.map((row) => [row.label, row]));
		expect(byLabel.get("orca-agent-status.ts")).toMatchObject({
			id: orca,
			sourceKind: "pi-user",
			scope: "global",
			enabled: true,
			enabledNative: true,
			disabledByDrone: false,
			toggleable: true,
			removable: false,
		});
		expect(byLabel.get("project-tool.ts")).toMatchObject({ sourceKind: "pi-project", scope: "project" });
		expect(byLabel.get("mcp")).toMatchObject({
			id: "builtin:mcp",
			sourceKind: "pi-builtin",
			toggleable: false,
		});
		expect(byLabel.get("npm:not-installed-pkg")).toMatchObject({
			missing: true,
			enabled: false,
			toggleable: false,
		});
		// Back-compat `local` carries the real Pi rows too.
		expect(listed.local.map((row) => row.id)).toContain(orca);
		// Read-only: no npm folder, no node_modules, settings untouched.
		expect(existsSync(join(agentDir, "npm"))).toBe(false);
		expect(readdirSync(agentDir).some((name) => name === "node_modules")).toBe(false);
		expect(readFileSync(join(agentDir, "settings.json"), "utf8")).toBe(settingsBefore);
	});

	it("never lists an untrusted project's .pi/extensions", async () => {
		const { router, cwd } = fixture(false);
		const listed = (await router.invoke("settings.listExtensions", [cwd])) as Listed;
		expect(listed.discovered.some((row) => row.label === "project-tool.ts")).toBe(false);
		expect(listed.discovered.some((row) => row.label === "orca-agent-status.ts")).toBe(true);
	});

	it("disables a discovered Pi extension for Drone sessions through extensionFilter", async () => {
		const { router, orca, agentDir, cwd } = fixture(true);
		await router.invoke("settings.setExtensionEnabled", [orca, false, cwd]);
		const blocking = await extensionFilter(agentDir, [])(orca);
		expect(typeof blocking).toBe("function");
		const listed = (await router.invoke("settings.listExtensions", [cwd])) as Listed;
		expect(listed.discovered.find((row) => row.id === orca)).toMatchObject({
			enabled: false,
			enabledNative: true,
			disabledByDrone: true,
		});
		await router.invoke("settings.setExtensionEnabled", [orca, true, cwd]);
		expect(await extensionFilter(agentDir, [])(orca)).toBeUndefined();
	});

	it("rejects builtin:*, the harness, unknown and traversal ids", async () => {
		const { router, orca, cwd } = fixture(true);
		for (const id of [
			"builtin:mcp",
			"drone-harness",
			join(orca, "..", "..", "settings.json"),
			"/etc/passwd",
		]) {
			await expect(router.invoke("settings.setExtensionEnabled", [id, false, cwd])).rejects.toMatchObject({
				code: "INVALID_ARGS",
			});
		}
		await expect(router.invoke("settings.listExtensions", ["relative/dir"])).rejects.toMatchObject({
			code: "INVALID_PATH",
		});
	});
});

describe("settings.setExtensionEnabled red-team guards (Item #544)", () => {
	it("blocks symlink ids, missing ids, untrusted project extension ids, and invalid cwd shapes", async () => {
		const { router, orca, cwd } = fixture(false);
		const linkPath = join(cwd, "link-to-orca.ts");
		symlinkSync(orca, linkPath);
		const untrustedProjectExt = join(cwd, ".pi", "extensions", "project-tool.ts");
		for (const id of [
			linkPath,
			untrustedProjectExt,
			"missing:user:npm:not-installed-pkg",
			`${orca}/../orca-agent-status.ts`,
		]) {
			await expect(router.invoke("settings.setExtensionEnabled", [id, false, cwd])).rejects.toMatchObject({
				code: "INVALID_ARGS",
			});
		}
		for (const badCwd of [join(cwd, "does-not-exist"), orca, `${cwd}\0evil`]) {
			await expect(
				router.invoke("settings.setExtensionEnabled", [orca, false, badCwd]),
			).rejects.toMatchObject({
				code: "INVALID_PATH",
			});
			await expect(router.invoke("extensions.listDiscovered", [badCwd])).rejects.toMatchObject({
				code: "INVALID_PATH",
			});
		}
		const discovered = (await router.invoke("extensions.listDiscovered", [
			cwd,
		])) as DiscoveredExtensionEntry[];
		expect(discovered.some((row) => row.label === "project-tool.ts")).toBe(false);
	});
});
