// @vitest-environment jsdom
import type { PiApi, SigningStatus } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { ResourceSidebar } from "../diff/ResourceSidebar";
import { blockedWithQuestions, handoff, report } from "./fixtures/handoff-fixtures";
import { HandoffCard } from "./HandoffCard";
import { SigningNotice } from "./SigningNotice";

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
// working directory; an unverifiable record says so on its card; a missing keychain or a broken key file
// is explained, and resetting the key needs a second, deliberate click (Enter never resets).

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

function signing(state: SigningStatus["state"]) {
	const pi = {
		getSigningStatus: vi.fn<PiApi["getSigningStatus"]>(async () => ({ state })),
		resetSigningKey: vi.fn<PiApi["resetSigningKey"]>(async () => ({ state: "ok" })),
	};
	vi.stubGlobal("pi", pi);
	return pi;
}

describe("keychain and key-file problems are explained", () => {
	it("no usable keychain: explains what stops working and offers no reset", async () => {
		signing("keychain-unavailable");
		render(<SigningNotice />);
		const notice = await screen.findByTestId("signing-notice");
		expect(notice.textContent).toContain("这台电脑没有可用的系统钥匙串");
		expect(notice.textContent).toContain("分析 bot 和审核 bot 暂时不能用");
		expect(within(notice).queryByRole("button")).toBeNull();
	});

	it.each(["ok", "unknown"] as const)("nothing to say when signing is %s", async (state) => {
		// T685: unknown = signing not used yet this run; the host did not touch the keychain, so no claim either way.
		const pi = signing(state);
		render(<SigningNotice />);
		await waitFor(() => expect(pi.getSigningStatus).toHaveBeenCalled());
		expect(screen.queryByTestId("signing-notice")).toBeNull();
	});

	it("a broken key file: reset asks twice, Enter never resets, and the confirmation says old records stop checking", async () => {
		const pi = signing("key-unreadable");
		const onReset = vi.fn();
		render(<SigningNotice onReset={onReset} />);
		const notice = await screen.findByTestId("signing-notice");
		expect(notice.textContent).toContain("核对记录用的密钥打不开");
		fireEvent.click(within(notice).getByRole("button", { name: "重置签名密钥…" }));
		const dialog = screen.getByRole("alertdialog", { name: "确定要重置签名密钥吗？" });
		expect(dialog.textContent).toContain("这会让所有已有记录变为无法核对");
		expect(dialog.textContent).toContain("这一步不能撤销。");
		expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "取消" }));
		const confirm = within(dialog).getByRole("button", { name: "重置" });
		confirm.focus();
		expect(fireEvent.keyDown(confirm, { key: "Enter" })).toBe(false);
		fireEvent.keyDown(dialog, { key: "Enter" });
		fireEvent.keyDown(window, { key: "Enter" });
		expect(pi.resetSigningKey).not.toHaveBeenCalled();
		fireEvent.keyDown(dialog, { key: "Escape" });
		expect(screen.queryByRole("alertdialog")).toBeNull();
		fireEvent.click(within(notice).getByRole("button", { name: "重置签名密钥…" }));
		await act(async () => {
			fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "重置" }));
		});
		expect(pi.resetSigningKey).toHaveBeenCalledWith({ confirm: true });
		expect(onReset).toHaveBeenCalledTimes(1);
		expect(screen.getByRole("status").textContent).toBe("已换上新密钥。之前的记录现在都无法核对。");
	});
});
