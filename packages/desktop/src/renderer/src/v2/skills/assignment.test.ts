// @vitest-environment jsdom
import type { BotSummary, ConfiguredPackageInfo, PackageSourceRecord } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { bot } from "../../components/bots/fixtures/bot-fixtures";
import { type MessageKey, translate } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import {
	assignmentPatch,
	bulkTargets,
	isLit,
	litSource,
	repoBulkAllBotsTargets,
	repoBulkTargets,
	repoCoverage,
	stripBots,
} from "./assignment";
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
		const rows = buildInstalled(sources, t).filter((item) => item.category === "plugin");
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

describe("T913 main bot full lighting, auto-map tooltip source, and repo bulk targets", () => {
	const skillCtx = {
		skillNames: ["main-delegate", "scanpy-qc", "deseq2-diff", "pubmed-search"],
		extensionNames: ["pi-plot"],
		mcpNames: ["pubmed"],
	};

	it("lights all installed skills on main bot even when playbooks are listed, honoring removedSkills", () => {
		const mainBot = bot("main", {
			main: true,
			skills: ["main-delegate", "main-deliver"],
			playbooks: ["main-delegate", "main-deliver"],
		});
		expect(isLit({ kind: "skill", name: "scanpy-qc" }, mainBot, skillCtx)).toBe(true);
		expect(litSource({ kind: "skill", name: "scanpy-qc" }, mainBot, skillCtx)).toBe("main-all");

		const mainWithRemoved = bot("main", {
			main: true,
			removedSkills: ["scanpy-qc"],
			hasCapabilityOverrides: true,
		});
		expect(isLit({ kind: "skill", name: "scanpy-qc" }, mainWithRemoved, skillCtx)).toBe(false);
		expect(isLit({ kind: "skill", name: "deseq2-diff" }, mainWithRemoved, skillCtx)).toBe(true);
	});

	it("reports auto-matched, built-in playbook, and overridden tooltip sources accurately and respects user-copied main skills", () => {
		const analysis = bot("analysis", {
			playbooks: ["differential-expression"],
			skills: ["differential-expression", "scanpy-qc", "pubmed-search"],
			autoSkills: ["scanpy-qc"],
			hasCapabilityOverrides: true,
		});
		expect(litSource({ kind: "skill", name: "scanpy-qc" }, analysis, skillCtx)).toBe("auto");
		expect(litSource({ kind: "skill", name: "differential-expression" }, analysis, skillCtx)).toBe("manual");
		expect(litSource({ kind: "skill", name: "pubmed-search" }, analysis, skillCtx)).toBe("override");
		expect(litSource({ kind: "skill", name: "deseq2-diff" }, analysis, skillCtx)).toBe("none");

		const userMain = bot("main", {
			main: true,
			source: "user",
			skills: ["scanpy-qc"],
		});
		expect(isLit({ kind: "skill", name: "scanpy-qc" }, userMain, skillCtx)).toBe(true);
		expect(isLit({ kind: "skill", name: "deseq2-diff" }, userMain, skillCtx)).toBe(false);
	});

	it("computes repoCoverage, single-bot repoBulkTargets, and all-bots repoBulkAllBotsTargets", () => {
		const repoSkills = ["scanpy-qc", "deseq2-diff"];
		const mainBot = bot("main", { main: true });
		const analysisPartial = bot("analysis", { skills: ["scanpy-qc"] });
		const analysisFull = bot("analysis", { skills: ["scanpy-qc", "deseq2-diff"] });
		const literatureEmpty = bot("literature", { skills: [] });

		expect(repoCoverage(repoSkills, analysisPartial, skillCtx)).toEqual({
			litCount: 1,
			total: 2,
			state: "partial",
		});
		expect(repoBulkTargets(repoSkills, analysisPartial, skillCtx)).toEqual({
			light: true,
			skillNames: ["deseq2-diff"],
		});
		expect(repoBulkTargets(repoSkills, analysisFull, skillCtx)).toEqual({
			light: false,
			skillNames: ["scanpy-qc", "deseq2-diff"],
		});

		const rows = [mainBot, analysisPartial, literatureEmpty].map(row);
		const planOn = repoBulkAllBotsTargets(repoSkills, rows, skillCtx);
		expect(planOn.light).toBe(true);
		expect(planOn.targets.map((t) => [t.row.bot.id, t.skillNames])).toEqual([
			["analysis", ["deseq2-diff"]],
			["literature", ["scanpy-qc", "deseq2-diff"]],
		]);

		const allFullRows = [mainBot, analysisFull].map(row);
		const planOff = repoBulkAllBotsTargets(repoSkills, allFullRows, skillCtx);
		expect(planOff.light).toBe(false);
		expect(planOff.targets.map((t) => t.row.bot.id)).toEqual(["main", "analysis"]);
	});
});
