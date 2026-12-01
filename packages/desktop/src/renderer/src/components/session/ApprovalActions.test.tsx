// @vitest-environment jsdom
import type { PermissionRequest } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { PermissionPicker } from "../composer/PermissionPicker";
import { ApprovalActions } from "./ApprovalActions";

vi.stubGlobal("React", React);
beforeEach(() => useI18nStore.setState({ language: "zh" }));
afterEach(cleanup);

const request = (extra: Partial<PermissionRequest> = {}): PermissionRequest => ({
	id: "perm-s1-1",
	sessionId: "s1",
	kind: "command",
	title: "bash: git push*",
	message: "git push",
	...extra,
});
const labels = () => screen.getAllByRole("button").map((button) => button.textContent);

describe("approval actions: three ways to remember plus deny", () => {
	it("shows deny, project-always, this-session and just-once, and answers with each", () => {
		const onRespond = vi.fn();
		render(<ApprovalActions request={request()} botConfirm={false} onRespond={onRespond} />);
		expect(labels()).toEqual(["拒绝Esc", "本项目总是允许A", "本会话允许S", "只这一次Enter"]);
		for (const button of screen.getAllByRole("button")) fireEvent.click(button);
		expect(onRespond.mock.calls.map(([answer]) => answer)).toEqual([
			"deny",
			"allowAlways",
			"allowSession",
			"allow",
		]);
	});

	it("offers no project-always choice for a session-only request (irreversible or download-and-run)", () => {
		render(
			<ApprovalActions request={request({ sessionOnly: true })} botConfirm={false} onRespond={vi.fn()} />,
		);
		expect(labels()).toEqual(["拒绝Esc", "本会话允许S", "只这一次Enter"]);
	});

	it("bot definition confirmation offers no remember choice at all", () => {
		render(<ApprovalActions request={request({ kind: "bot-definition" })} botConfirm onRespond={vi.fn()} />);
		expect(labels()).toHaveLength(2);
		expect(screen.queryByRole("button", { name: /本会话|本项目/ })).toBeNull();
	});
});

describe("permission mode picker", () => {
	it("lists only default and full access", () => {
		act(() => {
			useSessionsStore.setState({ activeSessionId: "s1", permissionModes: {} } as never);
			useSettingsStore.setState({ permissionGateOff: false });
		});
		render(<PermissionPicker />);
		fireEvent.click(screen.getByRole("button", { name: "权限模式" }));
		const options = screen.getAllByRole("button").slice(1);
		expect(options.map((option) => option.querySelector(".font-medium")?.textContent)).toEqual([
			"默认（推荐）",
			"完全放行",
		]);
	});
});
