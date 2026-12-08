import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { AppContract } from "./app";
import { channelOf } from "./define";

describe("AppContract", () => {
	it("accepts omitted resource context while retaining argument types", () => {
		for (const method of [AppContract.methods.filePreview, AppContract.methods.resourceOpenExternal]) {
			expect(Check(method.args, ["/papers/source.pdf", undefined])).toBe(true);
			expect(Check(method.args, ["/papers/source.pdf", undefined, undefined])).toBe(true);
			expect(Check(method.args, ["/papers/source.pdf", "/papers", true])).toBe(true);
			expect(Check(method.args, ["/papers/source.pdf", 123])).toBe(false);
		}
	});

	it("keeps stable app channels and validates metadata", () => {
		expect(channelOf(AppContract, "getInfo")).toBe("app:getInfo");
		expect(channelOf(AppContract, "getDiagnostics")).toBe("app:getDiagnostics");
		expect(channelOf(AppContract, "getDailyDir")).toBe("app:getDailyDir");
		expect(Check(AppContract.methods.checkResearchSkills.args, [])).toBe(true);
		expect(Check(AppContract.methods.getInfo.args, [])).toBe(true);
		expect(Check(AppContract.methods.getInfo.args, ["unexpected"])).toBe(false);
		expect(channelOf(AppContract, "addSkillRepository")).toBe("app:addSkillRepository");
		expect(
			Check(AppContract.methods.addSkillRepository.args, [
				{ kind: "local", source: "/tmp/skills", license: "MIT" },
			]),
		).toBe(true);
		expect(
			Check(AppContract.methods.addSkillRepository.args, [{ kind: "local", source: "", license: "MIT" }]),
		).toBe(false);
		const url = "https://raw.example.test/a/SKILL.md";
		const sha256 = "a".repeat(64);
		expect(channelOf(AppContract, "previewSkillUrl")).toBe("app:previewSkillUrl");
		expect(Check(AppContract.methods.previewSkillUrl.args, [url])).toBe(true);
		expect(Check(AppContract.methods.previewSkillUrl.args, ["http://raw.example.test/a/SKILL.md"])).toBe(
			false,
		);
		expect(
			Check(AppContract.methods.addSkillRepository.args, [
				{ kind: "url", source: url, license: "MIT", sha256 },
			]),
		).toBe(true);
		expect(
			Check(AppContract.methods.addSkillRepository.args, [
				{ kind: "url", source: url, license: "MIT", sha256: "nope" },
			]),
		).toBe(false);
		expect(
			Check(AppContract.methods.getInfo.result, {
				name: "Drone",
				version: "1.0.0",
				electron: "1",
				chrome: "1",
				node: "1",
				platform: "darwin",
				arch: "arm64",
				repoUrl: "https://github.com/Gyoungwe/Drone",
			}),
		).toBe(true);
	});

	it("declares the app events and keeps neutral channels for the vault root and skill packs", () => {
		expect(Object.keys(AppContract.events)).toEqual([
			"updateEvent",
			"researchSkillUpdateEvent",
			"hostPromptEvent",
		]);
		expect(channelOf(AppContract, "formalKnowledgeVault")).toBe("app:managedVaultRoot");
		expect(channelOf(AppContract, "getResearchSkillStatus")).toBe("skillPacks:status");
		expect(channelOf(AppContract, "checkResearchSkills")).toBe("skillPacks:check");
		expect(channelOf(AppContract, "updateResearchSkills")).toBe("skillPacks:update");
		expect(channelOf(AppContract, "restartForResearchSkills")).toBe("skillPacks:restart");
		expect(channelOf(AppContract, "researchSkillUpdateEvent")).toBe("skillPacks:updateEvent");
	});
});

describe("AppContract research skill args", () => {
	it("accepts optional single research skill sourceId while rejecting unknown IDs", () => {
		expect(Check(AppContract.methods.checkResearchSkills.args, ["bioskills"])).toBe(true);
		expect(Check(AppContract.methods.checkResearchSkills.args, [undefined])).toBe(true);
		expect(Check(AppContract.methods.checkResearchSkills.args, ["unknown-source"])).toBe(false);
		expect(Check(AppContract.methods.updateResearchSkills.args, [])).toBe(true);
		expect(Check(AppContract.methods.updateResearchSkills.args, ["bioskills"])).toBe(true);
		expect(Check(AppContract.methods.updateResearchSkills.args, ["unknown-source"])).toBe(false);
	});
});

describe("AppContract filePreview allowMissing arg", () => {
	it("accepts optional 4th boolean allowMissing flag and rejects non-boolean values", () => {
		expect(Check(AppContract.methods.filePreview.args, ["/papers/source.pdf", "/papers", true, true])).toBe(
			true,
		);
		expect(
			Check(AppContract.methods.filePreview.args, ["/papers/source.pdf", undefined, true, undefined]),
		).toBe(true);
		expect(Check(AppContract.methods.filePreview.args, ["/papers/source.pdf", "/papers", true, "yes"])).toBe(
			false,
		);
	});
});

describe("AppContract upgradeHomebrewShell", () => {
	it("declares stable channel and validates HomebrewUpgradeResult schema", () => {
		expect(channelOf(AppContract, "upgradeHomebrewShell")).toBe("app:upgradeHomebrewShell");
		expect(Check(AppContract.methods.upgradeHomebrewShell.args, [])).toBe(true);
		expect(Check(AppContract.methods.upgradeHomebrewShell.args, ["extra"])).toBe(false);
		expect(
			Check(AppContract.methods.upgradeHomebrewShell.result, {
				ok: true,
				updated: true,
				needsRestart: true,
				message: "壳体已通过 Homebrew 升级完成，重启应用即可生效",
			}),
		).toBe(true);
		expect(
			Check(AppContract.methods.upgradeHomebrewShell.result, {
				ok: false,
				updated: false,
				needsRestart: false,
				message: "未检测到 Homebrew",
				releaseUrl: "https://github.com/Gyoungwe/Drone/releases/latest",
			}),
		).toBe(true);
		expect(
			Check(AppContract.methods.upgradeHomebrewShell.result, {
				ok: true,
				updated: false,
				needsRestart: false,
				message: "ok",
				unexpected: true,
			}),
		).toBe(false);
	});
});
