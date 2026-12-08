import { describe, expect, it } from "vitest";
import { buildMenuTemplate } from "./menu";

describe("native menu template", () => {
	it("keeps native About, Edit, View (without zoom roles), Window and Quit roles", () => {
		const template = buildMenuTemplate("Drone");
		const roles = template.flatMap((menu) => [
			menu.role,
			...(Array.isArray(menu.submenu) ? menu.submenu.map((item) => item.role) : []),
		]);
		expect(roles).toEqual(
			expect.arrayContaining([
				"about",
				"quit",
				"editMenu",
				"reload",
				"toggleDevTools",
				"togglefullscreen",
				"windowMenu",
			]),
		);
		expect(roles).not.toContain("viewMenu");
		expect(roles).not.toContain("resetZoom");
		expect(roles).not.toContain("zoomIn");
		expect(roles).not.toContain("zoomOut");
		const items = template.flatMap((menu) => (Array.isArray(menu.submenu) ? menu.submenu : []));
		expect(items.some((item) => item.click || item.accelerator)).toBe(false);
	});
});
