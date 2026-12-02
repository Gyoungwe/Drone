// @vitest-environment jsdom
import type { PiApi } from "@drone/shared";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { ResourceSidebar } from "../diff/ResourceSidebar";
import { blockedWithQuestions, handoff, report } from "./fixtures/handoff-fixtures";
import { HandoffCard } from "./HandoffCard";

vi.hoisted(() => {
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		value: () => ({
			matches: false,
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
		}),
	});
});
vi.stubGlobal("React", React);

// T671 item 7: what the earlier reviews left for the UI — evidence previews are always confined to the
// working directory, and an unverifiable record says so on its card.

beforeEach(() => useI18nStore.setState({ language: "zh" }));
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("evidence previews stay inside the working directory", () => {
	it("asks the host for a confined preview when the target says so", async () => {
		const previewFile = vi.fn<PiApi["previewFile"]>(() => new Promise(() => undefined));
		vi.stubGlobal("pi", { previewFile });
		render(<ResourceSidebar target={{ href: "meta/samples.tsv", cwd: "/work/rice", confineToCwd: true }} />);
		await waitFor(() => expect(previewFile).toHaveBeenCalledWith("meta/samples.tsv", "/work/rice", true));
	});

	it("leaves ordinary previews as they were (no confinement flag)", async () => {
		const previewFile = vi.fn<PiApi["previewFile"]>(() => new Promise(() => undefined));
		vi.stubGlobal("pi", { previewFile });
		render(<ResourceSidebar target={{ href: "notes.md", cwd: "/work/rice" }} />);
		await waitFor(() => expect(previewFile).toHaveBeenCalledWith("notes.md", "/work/rice", undefined));
	});
});

describe("a record that cannot be checked says so on its card", () => {
	it("shows the plain-words note only when the host's check failed", () => {
		const bad = { ...handoff("r1", { report: report("pass") }), signatureValid: false };
		const { unmount } = render(<HandoffCard handoff={{ state: "ready", record: bad }} running={false} />);
		expect(screen.getByRole("note").textContent).toBe(
			"这份记录无法核对，可能在 Drone 之外被改过。交付前复核不认它。",
		);
		unmount();
		for (const signatureValid of [true, undefined]) {
			const record = { ...blockedWithQuestions("r2"), signatureValid };
			const view = render(<HandoffCard handoff={{ state: "ready", record }} running={false} />);
			expect(screen.queryByRole("note")).toBeNull();
			view.unmount();
		}
	});
});
