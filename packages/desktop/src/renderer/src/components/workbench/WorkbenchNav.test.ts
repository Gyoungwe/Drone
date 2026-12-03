// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { isPrimaryNavActive, WORKBENCH_NAV_ORDER } from "./WorkbenchNav";

describe("pluginized workbench navigation", () => {
	it("keeps the primary entries (Projects after New task, before Bots) ahead of the project tree", () => {
		expect(WORKBENCH_NAV_ORDER).toEqual(["newTask", "projects", "bots", "knowledge", "skills", "hosts"]);
	});

	it("highlights Projects only on the project space page", () => {
		const base = { settingsOpen: false, settingsCategory: "models" } as const;
		expect(isPrimaryNavActive("projects", { ...base, view: "projects" })).toBe(true);
		expect(isPrimaryNavActive("projects", { ...base, view: "chat" })).toBe(false);
		expect(isPrimaryNavActive("newTask", { ...base, view: "projects" })).toBe(false);
		expect(isPrimaryNavActive("hosts", { ...base, view: "projects" })).toBe(false);
	});

	it("highlights Bots only on the Bots page", () => {
		expect(
			isPrimaryNavActive("bots", { view: "bots", settingsOpen: false, settingsCategory: "models" }),
		).toBe(true);
		expect(isPrimaryNavActive("bots", { view: "bots", settingsOpen: true, settingsCategory: "models" })).toBe(
			false,
		);
		expect(
			isPrimaryNavActive("newTask", { view: "bots", settingsOpen: false, settingsCategory: "models" }),
		).toBe(false);
	});

	it("keeps the four primary entries aligned with their real destination", () => {
		expect(
			isPrimaryNavActive("newTask", { view: "chat", settingsOpen: false, settingsCategory: "models" }),
		).toBe(true);
		expect(
			isPrimaryNavActive("knowledge", { view: "knowledge", settingsOpen: false, settingsCategory: "models" }),
		).toBe(true);
		expect(isPrimaryNavActive("skills", { view: "chat", settingsOpen: true, settingsCategory: "mcp" })).toBe(
			true,
		);
		expect(
			isPrimaryNavActive("hosts", { view: "chat", settingsOpen: true, settingsCategory: "compute" }),
		).toBe(true);
	});

	it("does not leave New task highlighted while a settings destination is open", () => {
		expect(
			isPrimaryNavActive("newTask", { view: "chat", settingsOpen: true, settingsCategory: "skills" }),
		).toBe(false);
		expect(
			isPrimaryNavActive("hosts", { view: "chat", settingsOpen: false, settingsCategory: "compute" }),
		).toBe(false);
	});
});
