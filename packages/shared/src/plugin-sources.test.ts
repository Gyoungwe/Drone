import { describe, expect, it } from "vitest";
import { DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES, dronePluginSource } from "./plugin-sources";

describe("plugin source adapters", () => {
	it("keeps skill-only packages out of the plugin source", () => {
		expect(dronePluginSource({ name: "@gyoungwe/skill-only", pi: { skills: ["./skills/*"] } })).toBeNull();
		expect(
			dronePluginSource({
				name: "@gyoungwe/pi-knowledge",
				pi: { extensions: ["./dist/index.mjs"], skills: ["./skills/*"] },
			}),
		).toMatchObject({ piExtensions: ["./dist/index.mjs"], piSkills: ["./skills/*"] });
		expect(dronePluginSource({ name: "@other/plugin", pi: { extensions: ["./dist/index.mjs"] } })).toBeNull();
		expect(
			dronePluginSource(
				{ name: "@gyoungwe/desktop-ui-pack", version: "0.1.0" },
				{ entrypoints: { ui: "./ui/plugin.json" } },
			),
		).toMatchObject({ packageKind: "desktop-ui", uiContribution: true, piExtensions: [] });
	});

	it("keeps the static built-in list empty", () => {
		expect(DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES).toEqual([]);
	});
});
