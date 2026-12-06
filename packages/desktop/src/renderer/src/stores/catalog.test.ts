import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** window.pi 的 mock：catalog store 经 getPi() 访问，测试环境无 preload 注入 */
const piMock = vi.hoisted(() => ({
	searchCatalog: vi.fn(),
	listConfiguredPackages: vi.fn(),
}));
vi.mock("../api", () => ({ getPi: () => piMock }));

import { useCatalogStore } from "./catalog";

function resetStore() {
	useCatalogStore.setState({
		catalogType: "",
		catalogPackages: [],
		catalogPage: 0,
		catalogLoading: false,
		catalogSeq: 0,
		installErrors: {},
		removeErrors: {},
		lifecycleReceipts: {},
		configuredPackages: null,
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	resetStore();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("catalog store：防抖搜索", () => {
	it("setCatalogType 后 300ms 才触发一次搜索（防抖合并连续切换）", async () => {
		vi.useFakeTimers();
		piMock.searchCatalog.mockResolvedValue({ packages: [], total: 0, page: 1 });

		const { setCatalogType } = useCatalogStore.getState();
		setCatalogType("skill");
		setCatalogType("extension");

		await vi.advanceTimersByTimeAsync(299);
		expect(piMock.searchCatalog).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(piMock.searchCatalog).toHaveBeenCalledTimes(1);
		expect(piMock.searchCatalog).toHaveBeenCalledWith("", "extension", 1);
	});
});

describe("catalog store：竞态序号", () => {
	it("陈旧响应丢弃：先发后至的搜索结果不写入", async () => {
		let resolveFirst: (v: { packages: { name: string }[]; total: number; page: number }) => void = () => {};
		const first = new Promise<{ packages: { name: string }[]; total: number; page: number }>((r) => {
			resolveFirst = r;
		});
		piMock.searchCatalog
			.mockImplementationOnce(() => first)
			.mockResolvedValue({ packages: [{ name: "new" }], total: 1, page: 1 });

		const p1 = useCatalogStore.getState().searchCatalog(false);
		await useCatalogStore.getState().searchCatalog(false);
		expect(useCatalogStore.getState().catalogPackages).toEqual([{ name: "new" }]);

		resolveFirst({ packages: [{ name: "stale" }], total: 9, page: 1 });
		await p1;
		expect(useCatalogStore.getState().catalogPackages).toEqual([{ name: "new" }]);
	});
});
