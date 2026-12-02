// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { setSplashEnabled, splashMode } from "../../splash";
import type { DroneSplashOverlayProps } from "./DroneSplashOverlay";
import { SplashHost } from "./SplashHost";

const seen = vi.hoisted(() => ({ props: [] as DroneSplashOverlayProps[] }));

vi.stubGlobal("React", React);
vi.mock("./DroneSplashOverlay", () => ({
	DroneSplashOverlay: (props: DroneSplashOverlayProps) => {
		seen.props.push(props);
		return <section data-testid="drone-splash" />;
	},
}));

const last = () => {
	const props = seen.props.at(-1);
	if (!props) throw new Error("overlay not rendered");
	return props;
};

beforeEach(() => useI18nStore.setState({ language: "zh" }));
afterEach(() => {
	cleanup();
	seen.props.length = 0;
	localStorage.clear();
	sessionStorage.clear();
});

describe("SplashHost", () => {
	it("plays the full animation on first launch with localized milestone copy, leaving the 40px top bar", () => {
		render(<SplashHost version="0.33.4" />);
		expect(screen.getByTestId("drone-splash")).toBeTruthy();
		expect(last()).toMatchObject({ fast: false, insetTopPx: 40, skip: false });
		expect(last().copy.subtitle).toBe("生命科学研究工作台");
		expect(last().copy.milestones.map((m) => m.done)).toEqual([
			"找到了合适文献",
			"分析结果很完美",
			"文章写得很顺利",
			"Nature 已经见刊",
		]);
	});

	it("skips on Escape or click, and unmounts after completion remembering the version", () => {
		render(<SplashHost version="0.33.4" />);
		fireEvent.keyDown(window, { key: "Escape" });
		expect(last().skip).toBe(true);
		act(() => last().onComplete?.());
		expect(screen.queryByTestId("drone-splash")).toBeNull();
		expect(splashMode("0.33.4")).toBe("fast");

		cleanup();
		sessionStorage.clear();
		render(<SplashHost version="0.33.4" />);
		expect(last().fast).toBe(true);
		fireEvent.click(screen.getByTestId("drone-splash"));
		expect(last().skip).toBe(true);
	});

	it("renders nothing when turned off in settings or already played this run", () => {
		setSplashEnabled(false);
		render(<SplashHost version="0.33.4" />);
		expect(screen.queryByTestId("drone-splash")).toBeNull();
		cleanup();

		setSplashEnabled(true);
		sessionStorage.setItem("pi-splash-played", "1");
		render(<SplashHost version="0.33.4" />);
		expect(screen.queryByTestId("drone-splash")).toBeNull();
	});
});
