// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	readStorageJson,
	readStorageString,
	removeStorageItem,
	writeStorageJson,
	writeStorageString,
} from "./storage";

afterEach(() => {
	vi.restoreAllMocks();
	localStorage.clear();
});

describe("lib/storage", () => {
	it("reads and writes JSON with runtime guard validation", () => {
		const isConfig = (v: unknown): v is { count: number } =>
			typeof v === "object" && v !== null && typeof (v as { count?: unknown }).count === "number";

		expect(writeStorageJson("drone.v2.test", { count: 3 })).toBe(true);
		expect(readStorageJson("drone.v2.test", isConfig, { count: 0 })).toEqual({ count: 3 });

		// 校验失败时回退 fallback，不强转 as T
		writeStorageString("drone.v2.test", JSON.stringify({ count: "bad" }));
		expect(readStorageJson("drone.v2.test", isConfig, { count: 0 })).toEqual({ count: 0 });
	});

	it("falls back safely when JSON is corrupted", () => {
		localStorage.setItem("drone.v2.corrupt", "{broken json");
		const isArr = (v: unknown): v is string[] => Array.isArray(v);
		expect(readStorageJson("drone.v2.corrupt", isArr, ["default"])).toEqual(["default"]);
	});

	it("migrates legacy keys once when reading", () => {
		localStorage.setItem("pi-desktop.lang", "zh");
		expect(readStorageString("drone.v2.lang", ["pi-desktop.lang"])).toBe("zh");
		expect(localStorage.getItem("drone.v2.lang")).toBe("zh");
	});

	it("swallows QuotaExceededError on write and returns false", () => {
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new DOMException("Quota exceeded", "QuotaExceededError");
		});
		expect(writeStorageString("drone.v2.quota", "x")).toBe(false);
		expect(writeStorageJson("drone.v2.quota", { a: 1 })).toBe(false);
	});

	it("removes items safely without throwing", () => {
		localStorage.setItem("drone.v2.tmp", "1");
		removeStorageItem("drone.v2.tmp");
		expect(localStorage.getItem("drone.v2.tmp")).toBeNull();
	});
});
