import { workflowStage, workflowStageForSkill } from "@drone/shared";
import { describe, expect, it } from "vitest";

describe("phylogeny stage readiness", () => {
	it("is a registered stage owned by phylogenetics with a contract", () => {
		expect(workflowStage("phylogeny")?.commands).toEqual(["skill:phylogenetics", "skill:etetoolkit"]);
		expect(workflowStageForSkill("phylogenetics")?.id).toBe("phylogeny");
	});
});
