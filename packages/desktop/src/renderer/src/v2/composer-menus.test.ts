import { describe, expect, it, vi } from "vitest";
import { buildAllowedMenu, buildPermissionMenu } from "./composer-menus";

const t = ((key: string, params?: Record<string, unknown>) =>
	params ? `${key}:${JSON.stringify(params)}` : key) as Parameters<typeof buildPermissionMenu>[2];

describe("权限芯片菜单：「本项目已总是允许 N 项」补救入口", () => {
	it("没有记下的条目时不显示这一行", () => {
		const menu = buildPermissionMenu("default", vi.fn(), t, { count: 0, onOpen: vi.fn() });
		expect(menu.flat().some((item) => item.id === "permission:allowed")).toBe(false);
	});

	it("有条目时显示条数，点开进入逐条撤销", () => {
		const onOpen = vi.fn();
		const menu = buildPermissionMenu("default", vi.fn(), t, { count: 2, onOpen });
		const row = menu.flat().find((item) => item.id === "permission:allowed");
		expect(row?.label).toContain('"count":2');
		row?.onSelect();
		expect(onOpen).toHaveBeenCalled();
	});

	it("展开层每条一行，点哪条撤销哪条", () => {
		const onRevoke = vi.fn();
		const [rows = []] = buildAllowedMenu(["bash: git push*", "write: /out/*"], onRevoke, t);
		expect(rows).toHaveLength(2);
		rows[1]?.onSelect();
		expect(onRevoke).toHaveBeenCalledWith("write: /out/*");
	});
});
