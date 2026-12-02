// @vitest-environment jsdom
import type { AvailableModel } from "@drone/shared";
import { cleanup, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { horizonPath } from "../../components/ui/HorizonProgressLine";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { HomeBlock } from "./HomeBlock";

vi.stubGlobal("React", React);
vi.mock("../../components/composer/Composer", () => ({ Composer: () => <div data-testid="composer" /> }));
vi.mock("../../components/projects/ProjectBranchPicker", () => ({
	ProjectBranchPicker: () => <div data-testid="project-picker" />,
}));

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ models: [] });
});
afterEach(cleanup);

describe("V2 HomeBlock", () => {
	it("renders the compact wordmark lockup, the serif clock and greeting, the composer and the meadow line", () => {
		render(<HomeBlock />);
		const lockup = screen.getByTestId("wordmark-lockup");
		expect(lockup.textContent).toContain("Drone");
		expect(lockup.textContent).toContain("从文献到结论");
		expect(screen.getByTestId("home-live-clock").className).toContain("font-serif-sc");
		expect(screen.getByTestId("home-live-clock").className).toContain("v2-home-clock");
		expect(screen.getByTestId("composer")).toBeTruthy();
		expect(screen.getByTestId("horizon-line")).toBeTruthy();
		expect(screen.getByTestId("project-picker")).toBeTruthy();
	});

	it("lights the status dot once models are available", () => {
		const { unmount } = render(<HomeBlock />);
		expect(document.querySelector("[data-status]")?.getAttribute("data-status")).toBe("idle");
		unmount();
		useSessionsStore.setState({ models: [{ provider: "p", id: "m" } as AvailableModel] });
		render(<HomeBlock />);
		expect(document.querySelector("[data-status]")?.getAttribute("data-status")).toBe("done");
	});
});

describe("horizonPath", () => {
	it("draws the rolling meadow on the splash horizon curve and a level line for flat", () => {
		const ys = (d: string) => [...d.matchAll(/[ML][\d.]+ ([\d.]+)/g)].map((m) => Number(m[1]));
		const rolling = ys(horizonPath("rolling", 24));
		const flat = ys(horizonPath("flat", 24));
		expect(rolling).toHaveLength(25);
		expect(new Set(flat).size).toBe(1);
		expect(Math.max(...rolling) - Math.min(...rolling)).toBeGreaterThan(5);
	});
});
