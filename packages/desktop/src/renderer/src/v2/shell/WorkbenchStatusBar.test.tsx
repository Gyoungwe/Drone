// @vitest-environment jsdom
import type { SubscriptionQuotaSnapshot } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLanguage, useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { formatResetCountdown, quotaTone, selectSummaryBuckets } from "./quota-format";
import { WorkbenchStatusBar } from "./WorkbenchStatusBar";

const getSubscriptionQuotaMock = vi.fn<(opts?: { force?: boolean }) => Promise<SubscriptionQuotaSnapshot>>();
const isMobileMock = vi.fn(() => false);

vi.mock("../../api", () => ({
	getPi: () => ({
		getSubscriptionQuota: getSubscriptionQuotaMock,
	}),
}));

vi.mock("../mobile/use-mobile-layout", () => ({
	useIsMobileLayout: () => isMobileMock(),
}));

const SAMPLE_SNAPSHOT: SubscriptionQuotaSnapshot = {
	providers: [
		{
			providerId: "antigravity-acp",
			label: "Antigravity",
			fetchedAt: new Date(2026, 11, 9, 18, 5, 0).getTime(),
			groups: [
				{
					name: "Gemini Models",
					buckets: [
						{
							id: "gemini-5h",
							window: "5h",
							label: "5h",
							usedPercent: 6,
							remainingPercent: 94,
							resetAt: new Date(Date.now() + 95 * 60_000).toISOString(),
						},
						{
							id: "gemini-weekly",
							window: "weekly",
							label: "7d",
							usedPercent: 69,
							remainingPercent: 31,
							resetAt: new Date(Date.now() + 3 * 86_400_000 + 4 * 3_600_000).toISOString(),
						},
					],
				},
				{
					name: "Claude and GPT models",
					buckets: [
						{
							id: "claude-5h",
							window: "5h",
							label: "5h",
							usedPercent: 85,
							remainingPercent: 15,
							resetAt: new Date(Date.now() + 42 * 60_000).toISOString(),
						},
					],
				},
			],
		},
	],
};

beforeEach(async () => {
	await loadLanguage("zh");
	await loadLanguage("en");
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({
		cwd: "/Users/test/research/alpha-project",
		currentModel: { provider: "antigravity-acp", modelId: "gemini-3-pro" },
	});
	isMobileMock.mockReset().mockReturnValue(false);
	getSubscriptionQuotaMock.mockReset().mockResolvedValue(SAMPLE_SNAPSHOT);
});

afterEach(() => {
	cleanup();
});

describe("quota-format", () => {
	it("formats reset countdown for soon, under 1h, same day, and multi-day in zh and en", () => {
		const base = new Date(2026, 11, 9, 10, 0, 0).getTime();

		expect(formatResetCountdown(new Date(base + 30_000).toISOString(), base, "zh")).toEqual({
			compact: "即将刷新",
			detail: "即将刷新",
		});
		expect(formatResetCountdown(new Date(base - 1_000).toISOString(), base, "en")).toEqual({
			compact: "Soon",
			detail: "Soon",
		});

		expect(formatResetCountdown(new Date(base + 42 * 60_000).toISOString(), base, "zh")).toEqual({
			compact: "42m",
			detail: "42m (10:42)",
		});

		expect(formatResetCountdown(new Date(base + (3 * 60 + 12) * 60_000).toISOString(), base, "zh")).toEqual({
			compact: "3h12m",
			detail: "3h12m (13:12)",
		});

		const multiDay = new Date(2026, 11, 12, 5, 51, 0).getTime();
		const zhMulti = formatResetCountdown(new Date(multiDay).toISOString(), base, "zh");
		expect(zhMulti.compact).toBe("2天19h");
		expect(zhMulti.detail).toBe("2天19h (周六 05:51)");

		const enMulti = formatResetCountdown(new Date(multiDay).toISOString(), base, "en");
		expect(enMulti.compact).toBe("2d 19h");
		expect(enMulti.detail).toBe("2d 19h (Sat 05:51)");
	});

	it("maps usedPercent to idle / warn / err thresholds", () => {
		expect(quotaTone(0)).toBe("idle");
		expect(quotaTone(49)).toBe("idle");
		expect(quotaTone(50)).toBe("warn");
		expect(quotaTone(79)).toBe("warn");
		expect(quotaTone(80)).toBe("err");
		expect(quotaTone(100)).toBe("err");
	});

	it("prefers matching model group or falls back to tightest group", () => {
		const provider = SAMPLE_SNAPSHOT.providers[0];
		if (!provider) throw new Error("missing provider fixture");
		expect(selectSummaryBuckets(provider, "gemini-3-pro")?.groupName).toBe("Gemini Models");
		expect(selectSummaryBuckets(provider, "claude-opus-4")?.groupName).toBe("Claude and GPT models");
		expect(selectSummaryBuckets(provider, null)?.groupName).toBe("Claude and GPT models");
	});

	it("does not match Antigravity Claude group when current model belongs to another provider", () => {
		const antigravityProvider = {
			providerId: "antigravity-acp",
			label: "Antigravity",
			fetchedAt: Date.now(),
			groups: [
				{
					name: "Gemini Models",
					buckets: [{ id: "gemini-5h", window: "5h", label: "5h", usedPercent: 94, remainingPercent: 6 }],
				},
				{
					name: "Claude and GPT models",
					buckets: [{ id: "claude-5h", window: "5h", label: "5h", usedPercent: 0, remainingPercent: 100 }],
				},
			],
		};
		expect(selectSummaryBuckets(antigravityProvider, "claude-opus-5-5", "reclaude-cli")).toBeNull();
		expect(selectSummaryBuckets(antigravityProvider, "claude-opus-5-5", "antigravity-acp")?.groupName).toBe(
			"Claude and GPT models",
		);
	});

	it("does not show Antigravity 5h/7d quota for a selected Google AI Ultra model", async () => {
		useSessionsStore.setState({ currentModel: { provider: "google-ai-ultra", modelId: "gemini-4-neon" } });
		render(<WorkbenchStatusBar initialDelayMs={0} pollIntervalMs={60_000} />);

		await waitFor(() => expect(getSubscriptionQuotaMock).toHaveBeenCalledOnce());
		expect(screen.getByTestId("workbench-status-bar").textContent).not.toContain("gemini-4-neon");
		expect(screen.queryByTestId("statusbar-quota-antigravity-acp")).toBeNull();
		expect(screen.queryByText(/5h|7d/u)).toBeNull();
	});
});

describe("WorkbenchStatusBar", () => {
	it("renders compact 24px status bar with current-provider 5h/7d used %, opens details and refreshes", async () => {
		render(<WorkbenchStatusBar initialDelayMs={0} pollIntervalMs={60_000} />);

		const bar = screen.getByTestId("workbench-status-bar");
		expect(bar.textContent).not.toContain("alpha-project");
		expect(bar.textContent).not.toContain("gemini-3-pro");

		const trigger = await screen.findByTestId("statusbar-quota-antigravity-acp");
		expect(getSubscriptionQuotaMock.mock.calls[0]).toEqual([]);
		expect(trigger.textContent).toContain("Antigravity");
		expect(trigger.textContent).toContain("5h");
		expect(trigger.textContent).toContain("已用 6%");
		expect(trigger.textContent).toContain("7d");
		expect(trigger.textContent).toContain("已用 69%");

		fireEvent.click(trigger);
		const popover = screen.getByTestId("statusbar-quota-popover-antigravity-acp");
		expect(popover.getAttribute("data-popover-open")).toBe("true");
		expect(popover.textContent).toContain("Gemini Models");
		expect(popover.textContent).toContain("Claude and GPT models");
		expect(popover.textContent).toContain("已用 6% · 剩余 94%");
		expect(popover.textContent).toContain("已用 69% · 剩余 31%");
		expect(popover.textContent).toContain("已用 85% · 剩余 15%");

		const refreshBtn = screen.getByTestId("statusbar-quota-refresh");
		fireEvent.click(refreshBtn);
		await waitFor(() => {
			expect(getSubscriptionQuotaMock).toHaveBeenCalledWith({ force: true });
		});
	});

	it("keeps the active provider visible and folds remaining subscriptions into one control", async () => {
		const current = SAMPLE_SNAPSHOT.providers[0];
		if (!current) throw new Error("quota fixture missing current provider");
		getSubscriptionQuotaMock.mockResolvedValue({
			providers: [current, { ...current, providerId: "other-provider", label: "Other Provider" }],
		});
		render(<WorkbenchStatusBar initialDelayMs={0} pollIntervalMs={60_000} />);
		const active = await screen.findByTestId("statusbar-quota-antigravity-acp");
		expect(active.textContent).toContain("Antigravity");
		expect(screen.queryByTestId("statusbar-quota-other-provider")).toBeNull();
		fireEvent.click(screen.getByText("其他订阅"));
		expect(await screen.findByText("Other Provider")).toBeTruthy();
	});

	it("does not render on mobile layout and skips quota polling", () => {
		isMobileMock.mockReturnValue(true);
		const { container } = render(<WorkbenchStatusBar initialDelayMs={0} pollIntervalMs={60_000} />);
		expect(container.firstChild).toBeNull();
		expect(screen.queryByTestId("workbench-status-bar")).toBeNull();
		expect(getSubscriptionQuotaMock).not.toHaveBeenCalled();
	});

	it("ignores malformed error envelopes and retries once after empty initial response", async () => {
		vi.useFakeTimers();
		try {
			getSubscriptionQuotaMock
				.mockResolvedValueOnce({ code: "invalid_arguments" } as unknown as SubscriptionQuotaSnapshot)
				.mockResolvedValueOnce(SAMPLE_SNAPSHOT);
			render(<WorkbenchStatusBar initialDelayMs={0} pollIntervalMs={60_000} />);

			await act(async () => {
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(getSubscriptionQuotaMock).toHaveBeenCalledTimes(1);
			expect(screen.queryByTestId("statusbar-quota-antigravity-acp")).toBeNull();

			await act(async () => {
				await vi.advanceTimersByTimeAsync(30_000);
			});
			const trigger = screen.getByTestId("statusbar-quota-antigravity-acp");
			expect(trigger.textContent).toContain("Antigravity");
			expect(getSubscriptionQuotaMock).toHaveBeenCalledTimes(2);
			expect(getSubscriptionQuotaMock.mock.calls[0]).toEqual([]);
			expect(getSubscriptionQuotaMock.mock.calls[1]).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});
});
