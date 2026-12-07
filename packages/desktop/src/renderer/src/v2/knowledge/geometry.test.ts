import { describe, expect, it } from "vitest";
import { SAMPLE_EDGES, SAMPLE_NODES } from "../../../../../test/fixtures/sample-graph";
import {
	bezierEdge,
	clientToWorld,
	edgeStroke,
	evidenceArc,
	hasLink,
	neighborSet,
	nodeRadius,
	quadPoint,
	radialTargets,
	spawnTarget,
	zoomCamera,
} from "./geometry";
import { initialState, stepNode } from "./physics";

const tox = SAMPLE_NODES[0];
if (!tox) throw new Error("sample nodes missing");

describe("knowledge graph geometry", () => {
	it("sizes hubs above satellites and grows the focused node", () => {
		expect(nodeRadius(tox, false)).toBe(24);
		expect(nodeRadius(tox, true)).toBe(27);
		expect(nodeRadius({ ...tox, tier: "satellite" }, false)).toBe(16);
	});

	it("collects a node with its direct neighbours only", () => {
		expect([...neighborSet(SAMPLE_EDGES, "w_s07")].sort()).toEqual(["w_gse", "w_s07"]);
		expect(hasLink(SAMPLE_EDGES, "w_cd8", "w_tox")).toBe(true);
		expect(hasLink(SAMPLE_EDGES, "w_s07", "w_fig")).toBe(false);
	});

	it("starts and ends a bezier edge outside both node radii", () => {
		const geom = bezierEdge({ x: 0, y: 0 }, { x: 200, y: 0 }, 0, 20, 10);
		expect(geom.sx).toBeCloseTo(25);
		expect(geom.ex).toBeCloseTo(181);
		expect(geom.d).toBe("M 25.0 0.0 Q 100.0 0.0 181.0 0.0");
		expect(quadPoint(geom, 0)).toEqual({ x: geom.sx, y: geom.sy });
		expect(quadPoint(geom, 1)).toEqual({ x: geom.ex, y: geom.ey });
	});

	it("clamps the evidence arc and flips the large-arc flag past half", () => {
		expect(evidenceArc(10, 0)).toContain(" 0 0 1 ");
		expect(evidenceArc(10, 0.8)).toContain(" 0 1 1 ");
	});

	it("styles qc edges amber and dotted whether or not they are active", () => {
		expect(edgeStroke("qc", false)).toMatchObject({ arrow: "warn", dash: "3 3" });
		expect(edgeStroke("evidence", true)).toMatchObject({ arrow: "ink", dash: "5 4" });
		expect(edgeStroke("delivery", true).arrow).toBe("ok");
		expect(edgeStroke("delivery", false).arrow).toBe("muted");
	});

	it("lays the focused node at the centre and every other node around it", () => {
		const targets = radialTargets(SAMPLE_NODES, SAMPLE_EDGES, "w_tox");
		expect(targets.get("w_tox")).toEqual({ x: 380, y: 215 });
		expect(targets.size).toBe(SAMPLE_NODES.length);
	});

	it("zooms about the canvas centre within 60%–185%", () => {
		const cam = zoomCamera({ x: 0, y: 0, scale: 1 }, 10);
		expect(cam.scale).toBe(1.85);
		expect(zoomCamera(cam, 0.01).scale).toBe(0.6);
		const world = clientToWorld({ x: 380, y: 215 }, { left: 0, top: 0, width: 760, height: 430 }, cam);
		expect(world.x).toBeCloseTo(380);
		expect(world.y).toBeCloseTo(215);
	});

	it("keeps spawned nodes inside the safe area", () => {
		expect(spawnTarget({ x: 700, y: 400 }, 0)).toEqual({ x: 690, y: 370 });
	});

	it("springs a displaced node back toward its target", () => {
		const st = initialState({ x: 0, y: 0 }, 0, { x: 100, y: 0 });
		for (let i = 0; i < 200; i += 1) stepNode(st, i * 0.016, 0, null);
		expect(st.x).toBeCloseTo(100, 1);
	});
});
