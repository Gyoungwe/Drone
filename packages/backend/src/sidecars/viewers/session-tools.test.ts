import { describe, expect, it, vi } from "vitest";
import type { SidecarSupervisor } from "../supervisor";
import { createScienceViewerTools } from "./session-tools";

describe("createScienceViewerTools domain namespace declarations (Item #690 Stage 2)", () => {
	it("declares domain.literature-web on citations_* and domain.data-compute on dataset_* with deferred exposure", () => {
		const supervisor = {
			open: vi.fn(),
			action: vi.fn(),
		} as unknown as SidecarSupervisor;
		const tools = createScienceViewerTools({
			supervisor,
			cwd: "/tmp/project",
			getSessionId: () => "sess-1",
		});

		expect(tools).toHaveLength(8);
		const byName = new Map(tools.map((t) => [t.name, t]));
		for (const name of ["citations_load_audit", "citations_get_state"]) {
			const tool = byName.get(name);
			expect(tool?.exposure).toBe("deferred");
			expect(tool?.namespace).toEqual({ name: "domain.literature-web" });
		}
		for (const name of [
			"dataset_open_run",
			"dataset_get_progress",
			"dataset_get_state",
			"dataset_update_run",
			"dataset_clear_run",
			"dataset_set_view",
		]) {
			const tool = byName.get(name);
			expect(tool?.exposure).toBe("deferred");
			expect(tool?.namespace).toEqual({ name: "domain.data-compute" });
		}
	});
});
