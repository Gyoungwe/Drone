import { expect, it } from "vitest";
import { excludedSkillNames, SKILL_POLICY_CHANNEL } from "../src/router/skill-policy.ts";

it("reads only session-bound host skill exclusions over the versioned Pi event channel", () => {
	const calls: Array<{ channel: string; payload: unknown }> = [];
	const pi = {
		events: {
			emit: (channel: string, payload: unknown) => {
				calls.push({ channel, payload });
				const request = payload as { excludedSkills: string[] };
				request.excludedSkills.push("disabled-skill", "disabled-skill", "");
			},
		},
	};

	expect(excludedSkillNames(pi as never, "session-1")).toEqual(new Set(["disabled-skill"]));
	expect(calls).toHaveLength(1);
	expect(calls[0]).toMatchObject({
		channel: SKILL_POLICY_CHANNEL,
		payload: { v: 1, sessionId: "session-1" },
	});
});
