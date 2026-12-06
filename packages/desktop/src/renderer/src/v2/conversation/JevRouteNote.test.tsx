// @vitest-environment jsdom
import type { RouteHint } from "@drone/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
	Object.defineProperty(window, "matchMedia", {
		writable: true,
		value: vi.fn().mockImplementation(() => ({
			matches: false,
			media: "",
			onchange: null,
			addListener: vi.fn(),
			removeListener: vi.fn(),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			dispatchEvent: vi.fn(),
		})),
	});
});

import { MessageItem } from "../../components/chat/MessageItem";
import { useI18nStore } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { useJevSettingsFocus } from "../settings/jev-focus-store";
import { JevRouteNote } from "./JevRouteNote";

vi.stubGlobal("React", React);

const jevRoute: RouteHint = {
	domains: ["single-cell-omics", "unknown-custom-domain"],
	source: "jev",
	confidence: 0.84,
	named: [],
	text: "本轮按单细胞与转录组子域解锁相关技能，建议结合分析专科角色排查批次效应。",
};

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSettingsStore.setState({ open: false, category: "appearance" });
	useJevSettingsFocus.setState({ pendingSeq: 0 });
});

afterEach(() => {
	cleanup();
});

describe("JevRouteNote", () => {
	it("renders matched domain labels, confidence, expandable hint text, and opens Jev settings", () => {
		const openWithSpy = vi.spyOn(useSettingsStore.getState(), "openWith").mockImplementation(() => undefined);
		render(<JevRouteNote route={jevRoute} />);

		const note = screen.getByTestId("v2-jev-route-note");
		expect(note.textContent).toContain("Jev 科研路由");
		expect(note.textContent).toContain("单细胞与转录组 · unknown-custom-domain");
		expect(note.textContent).toContain("84%");
		expect(screen.queryByTestId("v2-jev-route-detail")).toBeNull();

		fireEvent.click(screen.getByTestId("v2-jev-route-toggle"));
		expect(screen.getByTestId("v2-jev-route-detail").textContent).toContain("批次效应");

		fireEvent.click(screen.getByTestId("v2-jev-route-settings-btn"));
		expect(useJevSettingsFocus.getState().pendingSeq).toBe(1);
		expect(openWithSpy).toHaveBeenCalledWith("models");
		openWithSpy.mockRestore();
	});

	it("renders inside MessageItem for source=jev and stays hidden for source=rule", () => {
		const { rerender } = render(
			<MessageItem
				message={{
					kind: "assistant",
					id: "route-hint-1",
					text: "",
					thinking: "",
					tools: [],
					timestamp: 1,
					route: jevRoute,
				}}
			/>,
		);
		expect(screen.getByTestId("v2-jev-route-note")).toBeTruthy();

		rerender(
			<MessageItem
				message={{
					kind: "assistant",
					id: "route-hint-2",
					text: "",
					thinking: "",
					tools: [],
					timestamp: 2,
					route: { ...jevRoute, source: "rule" },
				}}
			/>,
		);
		expect(screen.queryByTestId("v2-jev-route-note")).toBeNull();
	});

	it("renders route.text as escaped plain text without injecting HTML", () => {
		const xssRoute: RouteHint = {
			...jevRoute,
			text: '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>',
		};
		render(<JevRouteNote route={xssRoute} />);
		fireEvent.click(screen.getByTestId("v2-jev-route-toggle"));
		const detail = screen.getByTestId("v2-jev-route-detail");
		expect(detail.textContent).toBe(xssRoute.text);
		expect(detail.querySelector("img, script")).toBeNull();
	});
});
