import { describe, expect, it } from "vitest";
import { buildMenuTemplate } from "./menu";

describe("native menu template", () => {
	it("keeps only the native About, Edit, View, Window and Quit roles", () => {
		const template = buildMenuTemplate("Drone");
		const roles = template.flatMap((menu) => [
			menu.role,
			...(Array.isArray(menu.submenu) ? menu.submenu.map((item) => item.role) : []),
		]);
		expect(roles).toEqual(expect.arrayContaining(["about", "quit", "editMenu", "viewMenu", "windowMenu"]));
		const items = template.flatMap((menu) => (Array.isArray(menu.submenu) ? menu.submenu : []));
		expect(items.some((item) => item.click || item.accelerator)).toBe(false);
	});
});
