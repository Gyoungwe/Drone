// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useProjectTrustStore } from "../../stores/project-trust";
import { useSessionsStore } from "../../stores/sessions";
import { WithheldNote } from "./WithheldNote";

vi.stubGlobal("React", React);

const untrusted = { trusted: false, decision: false, protectedResources: false };
const trusted = { trusted: true, decision: true, protectedResources: false };
const pi = {
	getProjectTrust: vi.fn(async () => untrusted),
	reviewProjectTrust: vi.fn(async () => trusted),
};

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	vi.stubGlobal("pi", pi);
	useProjectTrustStore.setState({ states: {} });
	useSessionsStore.setState({
		activeSessionId: "s1",
		sessions: [{ sessionId: "s1", cwd: "/work/a", active: true, createdAt: 1, messageCount: 1 }],
	} as never);
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("WithheldNote 信任补救入口", () => {
	it("项目未信任时显示「信任这个项目」，点了走信任确认（reviewProjectTrust），不直接改信任", async () => {
		render(<WithheldNote kind="delivery" />);
		const button = await screen.findByTestId("v2-withheld-trust");
		expect(pi.reviewProjectTrust).not.toHaveBeenCalled();
		fireEvent.click(button);
		await waitFor(() => expect(pi.reviewProjectTrust).toHaveBeenCalledWith("/work/a"));
		await waitFor(() => expect(screen.queryByTestId("v2-withheld-trust")).toBeNull());
	});

	it("只读查询不会弹窗：渲染只调 getProjectTrust；已信任时不显示入口", async () => {
		pi.getProjectTrust.mockResolvedValueOnce(trusted);
		render(<WithheldNote kind="delivery" />);
		await waitFor(() => expect(pi.getProjectTrust).toHaveBeenCalledWith("/work/a"));
		expect(screen.queryByTestId("v2-withheld-trust")).toBeNull();
		expect(pi.reviewProjectTrust).not.toHaveBeenCalled();
	});

	it("知识库检查拦下的回复不显示信任入口", () => {
		render(<WithheldNote kind="knowledge" />);
		expect(screen.queryByTestId("v2-withheld-trust")).toBeNull();
		expect(pi.getProjectTrust).not.toHaveBeenCalled();
	});
});
