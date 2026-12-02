// @vitest-environment jsdom
import type { PermissionRequest, PiApi } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useI18nStore } from "../../i18n";
import { useTranscriptStore } from "../../stores/transcript";
import { PermissionCard } from "./PermissionCard";

vi.stubGlobal("React", React);

function request(): PermissionRequest {
	return { id: "perm-1", sessionId: "s1", kind: "command", title: "bash", message: "rm -rf build" };
}

function stubPi() {
	const respondPermission = vi.fn<PiApi["respondPermission"]>(async () => undefined);
	vi.stubGlobal("pi", { respondPermission } satisfies Partial<PiApi>);
	return respondPermission;
}

function mountDock(extra?: React.ReactNode) {
	render(
		<>
			<PermissionCard sessionId="s1" />
			{extra}
		</>,
	);
	act(() => useTranscriptStore.getState().addPermission("s1", request()));
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useTranscriptStore.setState({ bySession: {} });
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("approval dock shortcuts only answer keys meant for the dock", () => {
	it("Enter with focus on the page still allows once", () => {
		const respond = stubPi();
		mountDock();
		fireEvent.keyDown(document.body, { key: "Enter" });
		expect(respond).toHaveBeenCalledWith("perm-1", "allow");
	});

	it("Enter pressed inside another open dialog is not an approval", () => {
		const respond = stubPi();
		mountDock(
			<EditorialModal open title="安装插件" onClose={() => undefined}>
				<button type="button">安装</button>
			</EditorialModal>,
		);
		fireEvent.keyDown(screen.getByRole("button", { name: "安装" }), { key: "Enter" });
		expect(respond).not.toHaveBeenCalled();
	});

	it("Enter on the focused deny button denies instead of allowing", () => {
		const respond = stubPi();
		mountDock();
		const deny = screen.getByRole("button", { name: /拒绝/ });
		deny.focus();
		fireEvent.keyDown(deny, { key: "Enter" });
		fireEvent.click(deny);
		expect(respond).toHaveBeenCalledTimes(1);
		expect(respond).toHaveBeenCalledWith("perm-1", "deny");
	});

	it("typing a or s into a text field elsewhere does not allow always or for the session", () => {
		const respond = stubPi();
		mountDock(<input aria-label="仓库地址" />);
		const input = screen.getByRole("textbox", { name: "仓库地址" });
		fireEvent.keyDown(input, { key: "a" });
		fireEvent.keyDown(input, { key: "s" });
		fireEvent.keyDown(input, { key: "Enter" });
		expect(respond).not.toHaveBeenCalled();
	});
});
