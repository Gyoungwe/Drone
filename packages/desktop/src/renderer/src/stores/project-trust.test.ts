// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = (trusted: boolean, decision: boolean | null = trusted) => ({
	trusted,
	decision,
	protectedResources: true,
});
const pi = vi.hoisted(() => ({
	getProjectTrust: vi.fn(),
	reviewProjectTrust: vi.fn(),
}));
vi.mock("../api", () => ({ getPi: () => pi }));

import { confirmTrustBeforeSend, useProjectTrustStore } from "./project-trust";
import { useToastsStore } from "./toasts";

beforeEach(() => {
	useProjectTrustStore.setState({ states: {} });
	useToastsStore.setState({ toasts: [] });
});
afterEach(() => vi.clearAllMocks());

describe("confirmTrustBeforeSend（未信任项目的信任引导）", () => {
	it("已信任：只读查询放行，不弹信任确认", async () => {
		pi.getProjectTrust.mockResolvedValue(state(true));
		await expect(confirmTrustBeforeSend("/work/a")).resolves.toBe(true);
		expect(pi.reviewProjectTrust).not.toHaveBeenCalled();
	});

	it("未信任：先弹信任确认，用户信任后才放行", async () => {
		pi.getProjectTrust.mockResolvedValue(state(false));
		pi.reviewProjectTrust.mockResolvedValue(state(true));
		await expect(confirmTrustBeforeSend("/work/a")).resolves.toBe(true);
		expect(pi.reviewProjectTrust).toHaveBeenCalledWith("/work/a");
	});

	it("未信任且用户选「不信任」：不放行，并说明原因", async () => {
		pi.getProjectTrust.mockResolvedValue(state(false));
		pi.reviewProjectTrust.mockResolvedValue(state(false));
		await expect(confirmTrustBeforeSend("/work/a")).resolves.toBe(false);
		const toast = useToastsStore.getState().toasts.at(-1);
		expect(toast?.titleKey).toBe("workbench.v2Composer.trustBlocked");
		expect(toast?.detail).toBeTruthy();
	});

	it("只读查询不会弹窗：refresh 只调 getProjectTrust", async () => {
		pi.getProjectTrust.mockResolvedValue(state(false));
		await useProjectTrustStore.getState().refresh("/work/a");
		expect(pi.getProjectTrust).toHaveBeenCalledWith("/work/a");
		expect(pi.reviewProjectTrust).not.toHaveBeenCalled();
	});
});

describe("插件调不到改信任的接口", () => {
	it("插件宿主 API（window.DroneUI 清单）不暴露任何信任或「总是允许」接口", async () => {
		const { PLUGIN_HOST_API_MANIFEST } = await import("../plugins/host-api.manifest");
		expect(JSON.stringify(PLUGIN_HOST_API_MANIFEST)).not.toMatch(/trust|allowed/i);
	});
});
