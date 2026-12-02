// @vitest-environment jsdom
import type { PermissionRequest } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useTranscriptStore } from "../../stores/transcript";
import { PermissionCard } from "./PermissionCard";

vi.stubGlobal("React", React);

const respondPermission = vi.fn(async (_id: string, _answer: string) => undefined);

function addRequest(over: Partial<PermissionRequest> = {}) {
	act(() =>
		useTranscriptStore.getState().addPermission("s1", {
			id: "p1",
			sessionId: "s1",
			title: "bash: rm -rf*",
			message: "**不可逆操作**：无法恢复。\n\nrm -rf dist",
			kind: "command",
			...over,
		}),
	);
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	vi.stubGlobal("pi", { respondPermission });
	useTranscriptStore.setState({ bySession: {} });
});

afterEach(() => {
	cleanup();
	respondPermission.mockReset();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("V2 PermissionCard", () => {
	it("renders nothing without a pending request", () => {
		render(<PermissionCard sessionId="s1" />);
		expect(screen.queryByTestId("v2-permission-card")).toBeNull();
	});

	it("renders the action heading, markdown notes, the command and the remembered rule", () => {
		render(<PermissionCard sessionId="s1" />);
		addRequest();

		const card = screen.getByTestId("v2-permission-card");
		expect(screen.getByRole("heading", { name: "运行命令" })).toBeTruthy();
		expect(card.querySelector("strong")?.textContent).toBe("不可逆操作");
		expect(card.querySelector(".v2-perm-subject")?.textContent).toBe("rm -rf dist");
		expect(card.textContent).toContain("bash: rm -rf*");
	});

	it("sends the answer to the backend and removes the card once it is accepted", async () => {
		render(<PermissionCard sessionId="s1" />);
		addRequest();

		fireEvent.click(screen.getByRole("button", { name: "只这一次" }));
		await waitFor(() => expect(respondPermission).toHaveBeenCalledWith("p1", "allow"));
		await waitFor(() => expect(screen.queryByTestId("v2-permission-card")).toBeNull());
	});

	it("hides 'always allow in this project' for session-only requests", () => {
		render(<PermissionCard sessionId="s1" />);
		addRequest({ sessionOnly: true });
		expect(screen.queryByRole("button", { name: "本项目总是允许" })).toBeNull();
		expect(screen.getByRole("button", { name: "本会话允许" })).toBeTruthy();
	});

	it("keeps the request and shows the error when the backend rejects the answer", async () => {
		respondPermission.mockRejectedValueOnce(new Error("gate closed"));
		render(<PermissionCard sessionId="s1" />);
		addRequest();

		fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
		expect(await screen.findByRole("alert")).toHaveProperty("textContent", "gate closed");
		expect(useTranscriptStore.getState().bySession.s1?.pendingPermissions).toHaveLength(1);
	});
});
