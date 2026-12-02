// @vitest-environment jsdom
import type { SessionMeta } from "@drone/shared";
import { cleanup, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useProjectsStore } from "../../stores/projects";
import { SidebarSessions } from "./SidebarSessions";

vi.stubGlobal("React", React);

function session(index: number): SessionMeta {
	return {
		sessionId: `s-${index}`,
		sessionFile: `/tmp/s-${index}.jsonl`,
		cwd: "/work/alpha",
		name: `会话 ${String.fromCharCode(65 + index)}`,
		active: false,
		messageCount: 2,
		createdAt: Date.now() - index * 60_000,
	};
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	// 7 个会话 > 每项目 5 条：旧界面会出现项目底部「全部 (7)」
	useProjectsStore.setState({
		allSessions: Array.from({ length: 7 }, (_, i) => session(i)),
		addedProjects: [],
		loaded: true,
	});
});

afterEach(cleanup);

describe("SidebarSessions counts switch", () => {
	it("keeps the session count, relative times and per-project 全部 (n) by default (legacy)", () => {
		render(<SidebarSessions />);
		const text = screen.getByTestId("sidebar-sessions").textContent ?? "";
		expect(text).toContain("全部 (7)");
		expect(text).toMatch(/\d/);
	});

	it("shows no numbers and only the heading 全部 when counts are off (V2)", () => {
		render(<SidebarSessions counts={false} />);
		const root = screen.getByTestId("sidebar-sessions");
		expect(root.textContent).not.toMatch(/\d/);
		expect(screen.getAllByRole("button", { name: "全部" })).toHaveLength(1);
		expect(root.textContent).toContain("会话 A");
	});
});
