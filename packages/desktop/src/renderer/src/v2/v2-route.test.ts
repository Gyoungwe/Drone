import { describe, expect, it } from "vitest";
import { resolveV2Route } from "./v2-route";

describe("resolveV2Route", () => {
	it("shows the home block for the chat view while the active session is empty", () => {
		expect(resolveV2Route("chat", true)).toEqual({ kind: "home" });
	});

	it("shows the not-built conversation page once the session has messages", () => {
		expect(resolveV2Route("chat", false)).toEqual({ kind: "notBuilt", labelKey: "workbench.nav.chat" });
	});

	it("maps every sidebar destination to a not-built page with its nav label", () => {
		expect(resolveV2Route("bots", true)).toEqual({ kind: "notBuilt", labelKey: "workbench.nav.bots" });
		expect(resolveV2Route("knowledge", true)).toEqual({
			kind: "notBuilt",
			labelKey: "workbench.nav.knowledge",
		});
		expect(resolveV2Route("memory", true)).toEqual({ kind: "notBuilt", labelKey: "memoryPage.nav" });
		expect(resolveV2Route("schedule", true)).toEqual({ kind: "notBuilt", labelKey: "schedule.nav" });
	});

	it("treats plugin rail views as not built", () => {
		expect(resolveV2Route("plugin:demo:view", true)).toEqual({ kind: "notBuiltPlugin" });
	});
});
