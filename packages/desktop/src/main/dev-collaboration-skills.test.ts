import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { localFileKeyProtector } from "@drone/backend";
import { afterEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ app: { isPackaged: false } }));
vi.mock("electron", () => electron);

import { botHostOptions, devCollaborationSkillPaths } from "./bundled-resources";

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

function walkProductionSources(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walkProductionSources(full, out);
		else if (entry.isFile() && /\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name) && !entry.name.includes(".test."))
			out.push(full);
	}
	return out;
}

describe("T802 local 0600 key protector without OS keychain", () => {
	it("injects localFileKeyProtector from botHostOptions instead of electron keychain", () => {
		const options = botHostOptions();
		expect(options.hostKeyProtector).toBe(localFileKeyProtector);
		expect(options.hostKeyProtector.isEncryptionAvailable()).toBe(true);
		expect(options.hostKeyProtector.getSelectedStorageBackend?.()).toBe("local_file_0600");
	});

	it("keeps zero production references to electron keychain API across packages/*/src", () => {
		const forbidden = ["safe", "Storage"].join("");
		const packagesDir = join(import.meta.dirname, "../../../..");
		const hits: string[] = [];
		for (const pkg of readdirSync(packagesDir, { withFileTypes: true })) {
			if (!pkg.isDirectory()) continue;
			const srcDir = join(packagesDir, pkg.name, "src");
			if (!existsSync(srcDir)) continue;
			for (const file of walkProductionSources(srcDir)) {
				if (readFileSync(file, "utf8").includes(forbidden)) hits.push(file);
			}
		}
		expect(hits).toEqual([]);
	});
});
