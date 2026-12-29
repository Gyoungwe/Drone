import { expect, it } from "vitest";
import { buildContextualApproval, resolveOptionDecision } from "./contextual-options";

it("builds deterministic contextual options for all 4 resource_proposal types and blocks cross-scenario resource effects", () => {
	const install = buildContextualApproval({
		title: "resource_proposal:pack:builtin:literature",
		message: "Need citations",
		kind: "other",
		scenario: "resource_proposal",
		projectName: "bio-proj",
		resourceProposalContext: {
			proposalType: "install_missing",
			targetId: "pack:builtin:literature",
			title: "文献检索与引文核验",
		},
	});
	expect(install.explicit).toBe(true);
	expect(install.options.map((o) => o.effect)).toEqual([
		"resource_install_global",
		"resource_install_project",
		"resource_dismiss_session",
	]);
	expect(resolveOptionDecision(install, { optionId: "dismiss" })).toMatchObject({
		ok: true,
		decision: { allowed: false, answer: "deny", wireDecision: "deny" },
	});
	expect(resolveOptionDecision(install, { optionId: "install_global" })).toMatchObject({
		ok: true,
		decision: { allowed: true, answer: "allow", wireDecision: "once" },
	});

	const enable = buildContextualApproval({
		title: "resource_proposal:pack:builtin:literature",
		message: "Enable pack",
		scenario: "resource_proposal",
		resourceProposalContext: { proposalType: "enable_existing", targetId: "pack:builtin:literature" },
	});
	expect(enable.options.map((o) => o.effect)).toEqual([
		"resource_enable_project",
		"resource_enable_global",
		"resource_dismiss_session",
	]);

	const update = buildContextualApproval({
		title: "resource_proposal:update:lit",
		message: "Update pack",
		scenario: "resource_proposal",
		resourceProposalContext: {
			proposalType: "update_upstream",
			targetId: "update:lit",
			diffSummary: "a → b",
		},
	});
	expect(update.options.map((o) => o.effect)).toEqual(["resource_update", "resource_dismiss_session"]);

	const dedup = buildContextualApproval({
		title: "resource_proposal:dedup:old",
		message: "Archive old",
		scenario: "resource_proposal",
		resourceProposalContext: { proposalType: "dedup_archive", targetId: "dedup:old" },
	});
	expect(dedup.options.map((o) => o.effect)).toEqual(["resource_dedup_archive", "resource_dismiss_session"]);

	const nonResource = buildContextualApproval({ title: "custom_tool", message: "Run", kind: "other" });
	const tampered = {
		...nonResource,
		options: [...nonResource.options, { id: "r", effect: "resource_install_global" as const, label: "x" }],
	};
	expect(resolveOptionDecision(tampered, { optionId: "r" })).toMatchObject({ ok: false });
});
