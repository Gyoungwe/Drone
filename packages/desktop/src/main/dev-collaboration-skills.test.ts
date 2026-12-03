import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ app: { isPackaged: false }, safeStorage: {} }));
vi.mock("electron", () => electron);

import { devCollaborationSkillPaths } from "./bundled-resources";

const DEV_SKILLS = ["channel-pickup", "design-handoff"];

afterEach(() => {
	electron.app.isPackaged = false;
});

describe("development collaboration skills (T762)", () => {
	it("load in development", () => {
		const paths = devCollaborationSkillPaths();
		expect(paths).toHaveLength(1);
		for (const name of DEV_SKILLS) expect(existsSync(join(paths[0] ?? "", name, "SKILL.md"))).toBe(true);
	});

	it("are not loaded in the packaged app", () => {
		electron.app.isPackaged = true;
		expect(devCollaborationSkillPaths()).toEqual([]);
	});

	it("are not shipped in the installer", () => {
		const builder = readFileSync(join(import.meta.dirname, "../../electron-builder.yml"), "utf8");
		const shipped = builder.split("\n").filter((line) => /^\s*-\s*from:/.test(line));
		expect(shipped.some((line) => line.includes("resources/skills"))).toBe(false);
		for (const name of DEV_SKILLS)
			expect(
				builder
					.split("\n")
					.filter((l) => !l.trim().startsWith("#"))
					.join("\n"),
			).not.toContain(name);
	});
});
