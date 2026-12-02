// @vitest-environment jsdom
import type { DailyDiscoveryState } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { dailyCardView } from "./DailyDiscoveryCard";

const idea = (id: string, status: "new" | "saved" = "new") => ({
	id,
	title: id,
	idea: "",
	basis: [],
	test: "",
	whyOverlooked: "",
	createdAt: 1,
	status,
});

const state = (patch: Partial<DailyDiscoveryState> = {}): DailyDiscoveryState => ({
	enabled: true,
	lastRunAt: 10,
	lastError: null,
	lastOutcome: null,
	ideas: [],
	radar: [],
	...patch,
});

describe("today's discoveries card", () => {
	it("shows loading and the read error as they are", () => {
		expect(dailyCardView({ phase: "loading" })).toEqual({ kind: "loading" });
		expect(dailyCardView({ phase: "error", message: "boom" })).toEqual({ kind: "error", message: "boom" });
	});

	it("hides discoveries while no Vault is bound", () => {
		expect(dailyCardView({ phase: "ready", bound: false, daily: state({ ideas: [idea("a")] }) }).kind).toBe(
			"not-bound",
		);
	});

	it("lists only new ideas and keeps the last error visible", () => {
		const view = dailyCardView({
			phase: "ready",
			bound: true,
			daily: state({ ideas: [idea("a"), idea("b", "saved")], lastError: "model offline" }),
		});
		expect(view.kind === "items" && view.ideas.map((item) => item.id)).toEqual(["a"]);
		expect(view.kind === "items" && view.lastError).toBe("model offline");
	});

	it("explains an empty day from the last outcome", () => {
		const daily = state({ lastOutcome: { kind: "no-new-notes", at: 10, since: 1 } });
		expect(dailyCardView({ phase: "ready", bound: true, daily })).toMatchObject({
			kind: "empty",
			reason: "home.daily.empty.noNewNotes",
		});
		const never = state({ lastRunAt: null });
		expect(dailyCardView({ phase: "ready", bound: true, daily: never })).toMatchObject({
			reason: "home.daily.empty.neverRan",
		});
		expect(dailyCardView({ phase: "ready", bound: true, daily: state({ enabled: false }) }).kind).toBe(
			"disabled",
		);
	});
});
