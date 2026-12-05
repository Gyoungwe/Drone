import { describe, expect, it } from "vitest";
import { resolveV2Route } from "./v2-route";

describe("resolveV2Route", () => {
	it("shows the home block for the chat view while the active session is empty", () => {
		expect(resolveV2Route("chat", true)).toEqual({ kind: "home" });
	});

	it("shows the conversation page once the session has messages", () => {
		expect(resolveV2Route("chat", false)).toEqual({ kind: "conversation" });
	});

	it("maps every sidebar destination to its block", () => {
		expect(resolveV2Route("bots", true)).toEqual({ kind: "bots" });
		expect(resolveV2Route("skills", true)).toEqual({ kind: "skills" });
		expect(resolveV2Route("knowledge", true)).toEqual({ kind: "knowledge", layer: "knowledge" });
		expect(resolveV2Route("memory", true)).toEqual({ kind: "knowledge", layer: "memory" });
		expect(resolveV2Route("hosts", true)).toEqual({ kind: "hosts" });
		expect(resolveV2Route("schedule", true)).toEqual({ kind: "schedule" });
		expect(resolveV2Route("mobile", true)).toEqual({ kind: "mobile" });
		expect(resolveV2Route("mobile", false)).toEqual({ kind: "mobile" });
		expect(resolveV2Route("projects", true)).toEqual({ kind: "projects" });
		expect(resolveV2Route("projects", false)).toEqual({ kind: "projects" });
		expect(resolveV2Route("literature", true)).toEqual({ kind: "literature" });
		expect(resolveV2Route("literature", false)).toEqual({ kind: "literature" });
	});

	it("opens the knowledge page on the layer another page asked for (project space → Wiki)", () => {
		expect(resolveV2Route("knowledge", true, "wiki")).toEqual({ kind: "knowledge", layer: "wiki" });
		expect(resolveV2Route("memory", true, "wiki")).toEqual({ kind: "knowledge", layer: "memory" });
	});
});
