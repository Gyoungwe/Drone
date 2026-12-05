// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useConfirmStore } from "../confirm-store";
import type { CapItem } from "./capability-items";
import type { RecItem } from "./recommended";
import { installRecommended, updateSkillItem } from "./skill-actions";

const pi = {
	latestPackageVersions: vi.fn(
		async (names: string[]): Promise<Record<string, string | null>> =>
			Object.fromEntries(names.map((n) => [n, "2.3.0"])),
	),
	installPackage: vi.fn(async () => ({ status: "failed", error: { message: "stop after install" } })),
	updateSkillRepository: vi.fn(async () => ({
		repository: { id: "r1" },
		changedFiles: [],
		restartedRequired: true,
	})),
	updateResearchSkills: vi.fn(async () => undefined),
	updateInstalledSkill: vi.fn(async () => ({
		name: "archify",
		repository: "https://github.com/tt-a1i/archify",
		updatedFiles: 3,
	})),
};

const item: RecItem = {
	id: "package:pi-lab-notes",
	category: "plugin",
	name: "pi-lab-notes",
	type: "npm · someone",
	description: "",
	added: false,
	install: { kind: "package", name: "pi-lab-notes" },
};

/** The confirm request the install is waiting on, once it is shown. */
async function shownConfirm() {
	await vi.waitFor(() => expect(useConfirmStore.getState().pending).not.toBeNull());
	return useConfirmStore.getState().pending;
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	vi.stubGlobal("pi", pi);
});
afterEach(() => {
	useConfirmStore.getState().settle(false);
	vi.clearAllMocks();
	vi.unstubAllGlobals();
});

it("asks once with name, version, source and the in-process notice before a recommended package installs", async () => {
	const done = installRecommended(item);
	const request = await shownConfirm();
	expect(request?.title).toContain("pi-lab-notes");
	expect(request?.title).toContain("2.3.0");
	expect(request?.body).toContain("npm:pi-lab-notes@2.3.0");
	expect(request?.body).toMatch(/同一进程里运行/);
	expect(pi.installPackage).not.toHaveBeenCalled();
	useConfirmStore.getState().settle(true);
	await expect(done).rejects.toThrow("stop after install");
	// Exactly the version the dialog showed, not whatever npm calls latest at install time.
	expect(pi.installPackage).toHaveBeenCalledWith("pi-lab-notes", "2.3.0");
});

it("installs nothing when the user cancels or npm has no such package", async () => {
	const done = installRecommended(item);
	await shownConfirm();
	useConfirmStore.getState().settle(false);
	await done;
	pi.latestPackageVersions.mockResolvedValueOnce({ "pi-lab-notes": null });
	await expect(installRecommended(item)).rejects.toThrow(/not found/);
	expect(pi.installPackage).not.toHaveBeenCalled();
});

it("routes updateSkillItem across custom repo, official pack, and GitHub skill targets", async () => {
	const base: CapItem = {
		id: "skill:archify",
		category: "skill",
		name: "archify",
		type: "Skill",
		description: "",
		assign: null,
	};
	expect(await updateSkillItem(base)).toBe(false);

	expect(
		await updateSkillItem({ ...base, skillUpdate: { kind: "repo", repoId: "r1", repoLabel: "org/pack" } }),
	).toBe(true);
	expect(pi.updateSkillRepository).toHaveBeenCalledWith("r1");

	expect(await updateSkillItem({ ...base, skillUpdate: { kind: "official", repoLabel: "org/nature" } })).toBe(
		true,
	);
	expect(pi.updateResearchSkills).toHaveBeenCalledOnce();

	expect(
		await updateSkillItem({
			...base,
			skillUpdate: {
				kind: "github",
				skillPath: "/Users/u/.agents/skills/archify/SKILL.md",
				repoUrl: "https://github.com/tt-a1i/archify",
				repoLabel: "tt-a1i/archify",
			},
		}),
	).toBe(true);
	expect(pi.updateInstalledSkill).toHaveBeenCalledWith({
		name: "archify",
		skillPath: "/Users/u/.agents/skills/archify/SKILL.md",
		repoUrl: "https://github.com/tt-a1i/archify",
	});
});
