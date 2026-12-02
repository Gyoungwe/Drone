import { describe, expect, it, vi } from "vitest";

vi.mock("../App", () => ({
	default: function LegacyApp() {
		return null;
	},
}));
vi.mock("./AppV2", () => ({
	AppV2: function AppV2Stub() {
		return null;
	},
}));

import App from "../App";
import { AppV2 } from "./AppV2";
import { selectRootComponent } from "./select-root";

describe("selectRootComponent", () => {
	it("未设开关时渲染旧 App", () => {
		expect(selectRootComponent(undefined)).toBe(App);
		expect(selectRootComponent("")).toBe(App);
	});
	it("DRONE_UI=v2 时渲染 AppV2", () => {
		expect(selectRootComponent("v2")).toBe(AppV2);
	});
});
