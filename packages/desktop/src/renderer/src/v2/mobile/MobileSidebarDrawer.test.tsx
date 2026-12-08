// @vitest-environment jsdom
import type { SessionMeta } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { setDailyDirForTest } from "../../lib/daily";
import { useItemsStore } from "../../stores/items";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { useMobileLinkPrefs } from "../settings/mobile-link-prefs";
import { MobileSidebarDrawer } from "./MobileSidebarDrawer";
import { MobileTabBar } from "./MobileTabBar";
import { MobileTopBar } from "./MobileTopBar";
import { useMobileNavStore } from "./use-mobile-layout";

const sampleSession: SessionMeta = {
	sessionId: "sess-hcc-1",
	name: "GSE214092 批次校正与 DESeq2 差异分析",
	cwd: "/tmp/projects/肝癌免疫微环境",
	sessionFile: "/tmp/sessions/sess-hcc-1.jsonl",
	createdAt: Date.parse("2026-12-05T08:00:00.000Z"),
	modifiedAt: Date.parse("2026-12-05T09:00:00.000Z"),
	messageCount: 4,
	active: false,
	botId: "main",
};

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useMobileLinkPrefs.setState({ enabled: true, accessMode: "collaborate" });
	useMobileNavStore.setState({
		tab: "chat",
		hubSection: "projects",
		drawerOpen: false,
		forcedPreview: false,
	});
	useUiStore.setState({ view: "chat" });
	useSettingsStore.setState({ open: false });
	useItemsStore.setState({ needsYouCount: 2 });
	useSessionsStore.setState({
		activeSessionId: "sess-other",
		cwd: "/tmp/projects/肝癌免疫微环境",
		sessions: [sampleSession],
	});
	useProjectsStore.setState({
		loaded: true,
		addedProjects: ["/tmp/projects/肝癌免疫微环境"],
		allSessions: [sampleSession],
		selectedCwd: "/tmp/projects/肝癌免疫微环境",
	});
});

afterEach(() => {
	cleanup();
	setDailyDirForTest(null);
});

describe("MobileSidebarDrawer", () => {
	it("opens from MobileTopBar menu button, switches session and closes automatically", () => {
		const openSession = vi.fn().mockResolvedValue(undefined);
		useProjectsStore.setState({ openSession });
		render(
			<>
				<MobileTopBar />
				<MobileSidebarDrawer />
			</>,
		);

		expect(screen.queryByTestId("v2-mobile-drawer")).toBeNull();
		fireEvent.click(screen.getByTestId("v2-mobile-menu-btn"));
		expect(screen.getByTestId("v2-mobile-drawer")).toBeTruthy();

		const sessionBtn = screen.getByTestId("v2-m-drawer-session-sess-hcc-1");
		fireEvent.click(sessionBtn);

		expect(openSession).toHaveBeenCalledWith(sampleSession);
		expect(useUiStore.getState().view).toBe("chat");
		expect(useMobileNavStore.getState().drawerOpen).toBe(false);
		expect(screen.queryByTestId("v2-mobile-drawer")).toBeNull();
	});

	it("navigates to workbench entries and closes on Escape", () => {
		render(
			<>
				<MobileTopBar />
				<MobileSidebarDrawer />
			</>,
		);

		fireEvent.click(screen.getByTestId("v2-mobile-menu-btn"));
		fireEvent.click(screen.getByTestId("v2-m-drawer-nav-mobile"));
		expect(useUiStore.getState().view).toBe("mobile");
		expect(useMobileNavStore.getState().drawerOpen).toBe(false);

		fireEvent.click(screen.getByTestId("v2-mobile-menu-btn"));
		expect(screen.getByTestId("v2-mobile-drawer")).toBeTruthy();
		fireEvent.keyDown(document, { key: "Escape" });
		expect(useMobileNavStore.getState().drawerOpen).toBe(false);
	});

	it("lists Literature immediately below Projects and switches out of inbox/hub to literature view", () => {
		useMobileNavStore.setState({ tab: "inbox", drawerOpen: false });
		render(
			<>
				<MobileTopBar />
				<MobileSidebarDrawer />
			</>,
		);

		fireEvent.click(screen.getByTestId("v2-mobile-menu-btn"));
		const nav = screen.getByRole("navigation", { name: "工作台入口" });
		const buttons = Array.from(nav.querySelectorAll("button"));
		const testIds = buttons.map((btn) => btn.getAttribute("data-testid"));
		const projectsIdx = testIds.indexOf("v2-m-drawer-nav-projects");
		const literatureIdx = testIds.indexOf("v2-m-drawer-nav-literature");
		expect(projectsIdx).toBeGreaterThan(-1);
		expect(literatureIdx).toBe(projectsIdx + 1);

		fireEvent.click(screen.getByTestId("v2-m-drawer-nav-literature"));
		expect(useUiStore.getState().view).toBe("literature");
		expect(useMobileNavStore.getState().tab).toBeNull();
		expect(useMobileNavStore.getState().drawerOpen).toBe(false);
		expect(screen.getByTestId("v2-mobile-topbar").textContent).toContain("文献阅读");
	});

	it("clears bottom tab highlight on non-tab views like Mobile Link and sets title/aria-label on topbar title", () => {
		render(
			<>
				<MobileTopBar />
				<MobileTabBar />
				<MobileSidebarDrawer />
			</>,
		);

		fireEvent.click(screen.getByTestId("v2-mobile-menu-btn"));
		fireEvent.click(screen.getByTestId("v2-m-drawer-nav-mobile"));

		expect(useUiStore.getState().view).toBe("mobile");
		expect(useMobileNavStore.getState().tab).toBeNull();
		const tabs = screen.getByTestId("v2-mobile-tabbar").querySelectorAll("button");
		for (const tabBtn of tabs) {
			expect(tabBtn.classList.contains("is-active")).toBe(false);
			expect(tabBtn.getAttribute("aria-current")).toBeNull();
		}
		const topTitle = screen.getByTestId("v2-mobile-topbar").querySelector(".v2-m-topbar-title");
		expect(topTitle?.getAttribute("title")).toBe("手机互联");
		expect(topTitle?.getAttribute("aria-label")).toBe("手机互联");
	});
});

describe("MobileTopBar", () => {
	it("falls back to getDailyDir when clicking top-bar plus with null cwd and no selected project", async () => {
		const getDailyDir = vi.fn().mockResolvedValue("/tmp/.drone/daily");
		const createDraftSession = vi.fn();
		Object.defineProperty(window, "pi", {
			configurable: true,
			value: { getDailyDir },
		});
		setDailyDirForTest(null);
		useSessionsStore.setState({ activeSessionId: null, cwd: null, createDraftSession });
		useProjectsStore.setState({ selectedCwd: null });
		useUiStore.setState({ view: "skills" });
		useMobileNavStore.setState({ tab: "hub" });

		render(<MobileTopBar />);
		fireEvent.click(screen.getByTestId("v2-mobile-new-task"));

		await waitFor(() => {
			expect(getDailyDir).toHaveBeenCalledOnce();
			expect(createDraftSession).toHaveBeenCalledWith("/tmp/.drone/daily");
		});
		expect(useUiStore.getState().view).toBe("chat");
		expect(useMobileNavStore.getState().tab).toBe("chat");
	});

	it("deduplicates rapid taps while initDailyDir is pending on cold start", async () => {
		let resolveDaily: ((dir: string) => void) | undefined;
		const getDailyDir = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					resolveDaily = resolve;
				}),
		);
		const createDraftSession = vi.fn();
		Object.defineProperty(window, "pi", {
			configurable: true,
			value: { getDailyDir },
		});
		setDailyDirForTest(null);
		useSessionsStore.setState({ activeSessionId: null, cwd: null, createDraftSession });
		useProjectsStore.setState({ selectedCwd: null });

		render(<MobileTopBar />);
		const btn = screen.getByTestId("v2-mobile-new-task");
		fireEvent.click(btn);
		fireEvent.click(btn);
		fireEvent.click(btn);

		expect(getDailyDir).toHaveBeenCalledOnce();
		resolveDaily?.("/tmp/.drone/daily");
		await waitFor(() => {
			expect(createDraftSession).toHaveBeenCalledOnce();
			expect(createDraftSession).toHaveBeenCalledWith("/tmp/.drone/daily");
		});
	});
});
