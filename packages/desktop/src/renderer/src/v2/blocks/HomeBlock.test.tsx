// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { HomeBlock } from "./HomeBlock";

vi.stubGlobal("React", React);
vi.mock("../../components/composer/Composer", () => ({ Composer: () => <div data-testid="composer" /> }));
vi.mock("../../components/projects/ProjectBranchPicker", () => ({
	ProjectBranchPicker: () => <div data-testid="project-picker" />,
}));

const follows = (a: Element, b: Element) =>
	Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	// jsdom 没有画布：MeadowLine 拿不到 2d 上下文时不绘制
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("V2 HomeBlock", () => {
	it("keeps the earlier home scheme: serif clock, date, greeting and intro from the shared HomeGreeting", () => {
		render(<HomeBlock />);
		expect(screen.getByTestId("home-live-clock").className).toContain("font-serif-sc");
		expect(screen.getByTestId("home-greeting").textContent).toContain("从文献到结论");
		expect(screen.queryByTestId("wordmark-lockup")).toBeNull();
	});

	it("puts the still meadow (hookable by the home-horizon setting) between the composer and the project picker", () => {
		render(<HomeBlock />);
		const meadow = screen.getByTestId("meadow-line");
		expect(meadow.className).toContain("v2-home-meadow");
		expect(follows(screen.getByTestId("composer"), meadow)).toBe(true);
		expect(follows(meadow, screen.getByTestId("project-picker"))).toBe(true);
	});
});
