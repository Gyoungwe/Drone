import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionMode } from "@drone/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createDecisionLandings, type DecisionLandingHost } from "../src/decisions/landings";
import { createMemoryPlacement, MODEL_PLACEMENT_REASONS } from "../src/decisions/memory-placement";
import {
	decideMemoryPlacement,
	type MemoryPlacementJudge,
	type PlacementInput,
} from "../src/memory/placement";
import { MemoryStore } from "../src/memory/store";
import type { ToolDefinition } from "../src/session-engine/sdk";
import { makeMemoryNoteTool } from "../src/tools/memory-note";
import { type MemoryToolHost, makeOwnedMemorySaveTool } from "../src/tools/memory-save";
import type { FakeRequest } from "./decision-fake-server";
import { answeringPoint, failingPoint, SEVEN_FAILURES, wire } from "./decision-landing-cases";

const closers: (() => Promise<void>)[] = [];
const cleanups: (() => void)[] = [];
afterEach(async () => {
	await Promise.all(closers.splice(0).map((close) => close()));
	for (const cleanup of cleanups.splice(0)) cleanup();
});

const modes: Record<string, PermissionMode> = { main: "default", full: "fullAccess" };
const modeOf = (id: string): PermissionMode => modes[id] ?? "default";
const META = { sessionId: "main", kind: "feedback", title: "Prefers Chinese answers" };
const INPUTS: Record<string, PlacementInput> = {
	global: { text: "BODY", botDefault: "global", projectAvailable: true },
	project: { text: "BODY", projectAvailable: true },
	requestedGlobal: { text: "BODY", requested: "global", projectAvailable: true },
	noProject: { text: "BODY", projectAvailable: false },
};

/** A fake service answering the layer and sensitivity questions with the given values. */
function answers(layer: string, sensitive: boolean) {
	return (request: FakeRequest) =>
		"layer" in request.body.questions
			? { layer: wire("choice", layer) }
			: { sensitive: wire("noul", sensitive) };
}

describe("memory placement landing", () => {
	it.each(SEVEN_FAILURES)("%s: exactly the deterministic placement", async (failure) => {
		const { point, fake } = await failingPoint(failure, closers);
		const place = createMemoryPlacement(point, modeOf);
		for (const input of Object.values(INPUTS))
			expect(await place(input, META)).toEqual(decideMemoryPlacement(input));
		if (failure === "disabled" || failure === "no-key") expect(fake.requests).toHaveLength(0);
	});

	it("full access, in the session or in a child's parent, asks nothing", async () => {
		const { point, fake } = await answeringPoint(answers("skip", true), closers);
		const place = createMemoryPlacement(point, modeOf);
		expect(await place(INPUTS.global, { ...META, sessionId: "full" })).toEqual(
			decideMemoryPlacement(INPUTS.global),
		);
		expect(fake.requests).toHaveLength(0);
	});

	it("a child is judged by its parent's mode (composition root wiring)", async () => {
		const { point, fake } = await answeringPoint(answers("skip", true), closers);
		const parents: Record<string, string> = { child: "full" };
		const landings = createDecisionLandings(point, {
			sessionPermissions: { getMode: modeOf },
			bots: {
				runs: { liveIdentity: (id: string) => (parents[id] ? { parentSessionId: parents[id] } : undefined) },
				discover: async () => [],
			} as unknown as DecisionLandingHost["bots"],
		});
		const child = await landings.memoryPlacement(INPUTS.global, { ...META, sessionId: "child" });
		expect(child).toEqual(decideMemoryPlacement(INPUTS.global));
		expect(fake.requests).toHaveLength(0);
		parents.child = "main";
		expect((await landings.memoryPlacement(INPUTS.global, { ...META, sessionId: "child" })).layer).toBe(
			"skip",
		);
		expect(fake.requests).toHaveLength(2);
	});

	it("sends only the kind and title; the body never leaves", async () => {
		const { point, fake } = await answeringPoint(answers("global", false), closers);
		await createMemoryPlacement(point, modeOf)({ ...INPUTS.global, text: "SECRET-BODY-4471" }, META);
		expect(fake.requests).toHaveLength(2);
		for (const request of fake.requests) {
			expect(request.body.state).toEqual({ kind: "feedback", title: "Prefers Chinese answers" });
			expect(request.raw).not.toContain("SECRET-BODY-4471");
		}
	});

	it("a confident 'sensitive' keeps the memory back, whatever the layer", async () => {
		const { point } = await answeringPoint(answers("global", true), closers);
		const place = createMemoryPlacement(point, modeOf);
		for (const input of Object.values(INPUTS))
			expect(await place(input, META)).toEqual({
				layer: "skip",
				sensitive: true,
				reason: MODEL_PLACEMENT_REASONS.sensitive,
			});
	});

	it("'not sensitive' and 'global' never change the rule's result (only stricter)", async () => {
		const { point } = await answeringPoint(answers("global", false), closers);
		const place = createMemoryPlacement(point, modeOf);
		for (const input of Object.values(INPUTS))
			expect(await place(input, META)).toEqual(decideMemoryPlacement(input));
	});

	it("'project' narrows global to project when a project is open; 'skip' keeps it back", async () => {
		const narrowing = await answeringPoint(answers("project", false), closers);
		const narrow = createMemoryPlacement(narrowing.point, modeOf);
		expect((await narrow(INPUTS.requestedGlobal, META)).layer).toBe("project");
		expect((await narrow(INPUTS.project, META)).layer).toBe("project");
		expect((await narrow(INPUTS.noProject, META)).layer).toBe("global");
		const skipping = await answeringPoint(answers("skip", false), closers);
		expect(await createMemoryPlacement(skipping.point, modeOf)(INPUTS.project, META)).toMatchObject({
			layer: "skip",
			reason: MODEL_PLACEMENT_REASONS.skip,
		});
	});
});

describe("memory tools through the landing", () => {
	function world(place: MemoryPlacementJudge) {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "drone-mem-landing-")));
		const project = join(root, "project");
		mkdirSync(project);
		const store = new MemoryStore(join(root, "agent", "memory", "memory.db"));
		cleanups.push(() => {
			store.close();
			rmSync(root, { recursive: true, force: true });
		});
		const host: MemoryToolHost = {
			store: () => store,
			place,
			writer: async () => ({ author: "bot:main", botDefault: "global" }),
		};
		const ctx = {
			cwd: project,
			isProjectTrusted: () => true,
			sessionManager: { getSessionId: () => "main" },
		};
		const run = (tool: unknown, params: Record<string, unknown>) =>
			(tool as ToolDefinition).execute("t", params as never, undefined, undefined, ctx as never);
		return { host, run };
	}

	it("memory_save and memory_note send no body and refuse a memory flagged sensitive", async () => {
		const { point, fake } = await answeringPoint(answers("global", true), closers);
		const { host, run } = world(createMemoryPlacement(point, modeOf));
		const body = "patient P001 genotype AA";
		await expect(
			run(makeOwnedMemorySaveTool(host), { type: "user", name: "Cohort note", body }),
		).rejects.toThrow(MODEL_PLACEMENT_REASONS.sensitive);
		await expect(
			run(makeMemoryNoteTool(host), { title: "Cohort note", body, claim: "fact" }),
		).rejects.toThrow(MODEL_PLACEMENT_REASONS.sensitive);
		expect(fake.requests).toHaveLength(4);
		for (const request of fake.requests) expect(request.raw).not.toContain("P001");
		expect(fake.requests.map((r) => r.body.state)).toContainEqual({ kind: "fact", title: "Cohort note" });
	});

	it("saves where the rule says when the model has no objection", async () => {
		const { point } = await answeringPoint(answers("global", false), closers);
		const { host, run } = world(createMemoryPlacement(point, modeOf));
		const saved = await run(makeOwnedMemorySaveTool(host), { type: "user", name: "Lang", body: "zh" });
		expect((saved.details as { layer: string }).layer).toBe("global");
	});
});
