// @vitest-environment jsdom
import type { BotSummary, ConfiguredPackageInfo, PackageSourceRecord } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { bot } from "../../components/bots/fixtures/bot-fixtures";
import { type MessageKey, translate } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import { assignmentPatch, bulkTargets, isLit, stripBots } from "./assignment";
import { assignContext, buildInstalled, type CapSources } from "./capability-items";

// Pi plugins on the skills page: which rows get a strip, and how lighting maps to `extensions`.

const t = (key: MessageKey, params?: Record<string, string | number>) => translate("zh", key, params);
const configured: ConfiguredPackageInfo[] = [
	{ source: "npm:pi-plot@2.0.0", scope: "user" },
	{ source: "/agent/drone-sources/pi-audit-abc123", scope: "user" },
	{ source: "npm:@gyoungwe/knowledge", scope: "user" },
];
const record: PackageSourceRecord = {
	kind: "git",
	source: "https://github.com/org/pi-audit.git",
	packageName: "pi-audit",
	contentSha256: "d".repeat(64),
	integrity: "c".repeat(40),
	installPath: "/agent/drone-sources/pi-audit-abc123",
	installedAt: "2026-12-02T00:00:00.000Z",
};
const sources: CapSources = {
	skills: [],
	repositories: [],
	mcpConfig: null,
	mcpStatus: null,
	zotero: null,
	institutional: null,
	configured,
	pluginSources: [record],
};
const ctx = assignContext(sources);
const plugin = { kind: "extension", name: "pi-plot" } as const;
const row = (summary: BotSummary): BotRow => ({ key: summary.id, bot: summary, mainConflict: false });

describe("plugin rows", () => {
	it("third-party packages are assigned by package name; first-party ones are not governed", () => {
		const rows = buildInstalled(sources, "zh", t).filter((item) => item.category === "plugin");
		expect(rows.map((item) => [item.name, item.assign, item.noStrip])).toEqual([
			["pi-plot", { kind: "extension", name: "pi-plot" }, undefined],
			["pi-audit", { kind: "extension", name: "pi-audit" }, undefined],
			["@gyoungwe/knowledge", null, "builtin"],
		]);
		expect(ctx.extensionNames).toEqual(["pi-plot", "pi-audit"]);
	});
});

describe("plugin lighting mirrors the backend default", () => {
	it("a child bot without a list (or an empty one) has none; the main bot without a list has all", () => {
		expect(isLit(plugin, bot("helper"), ctx)).toBe(false);
		expect(isLit(plugin, bot("helper", { extensions: [] }), ctx)).toBe(false);
		expect(isLit(plugin, bot("main", { main: true }), ctx)).toBe(true);
		expect(isLit(plugin, bot("main", { main: true, extensions: ["pi-audit"] }), ctx)).toBe(false);
	});

	it("lighting adds the name; unlighting on the main bot writes every other third-party plugin", () => {
		expect(assignmentPatch(plugin, bot("helper"), true, ctx)).toEqual({ extensions: ["pi-plot"] });
		expect(assignmentPatch(plugin, bot("main", { main: true }), false, ctx)).toEqual({
			extensions: ["pi-audit"],
		});
		expect(assignmentPatch(plugin, bot("helper", { extensions: ["pi-plot", "x"] }), false, ctx)).toEqual({
			extensions: ["x"],
		});
	});

	it("「全部」 lights every unlit editable bot except scout", () => {
		const rows = [bot("main", { main: true }), bot("literature"), bot("scout")].map(row);
		expect(stripBots(rows, plugin).map((r) => r.key)).toEqual(["main", "literature"]);
		expect(bulkTargets(rows, plugin, ctx)).toMatchObject({ light: true, rows: [{ key: "literature" }] });
	});
});
