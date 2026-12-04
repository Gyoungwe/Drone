// @vitest-environment jsdom
import type { MemoryEntryView } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("React", React);

const pi = {
	memoryFindBySource: vi.fn(),
};

vi.mock("../../api", () => ({ getPi: () => pi }));

import { MemoryLayer } from "./MemoryLayer";
import { MemoryRow } from "./MemoryRow";
import type { KnView } from "./use-kn-view";

const ENTRY: MemoryEntryView = {
	ref: { layer: "project", kind: "file", file: "qc-threshold.md" },
	layer: "project",
	kind: "file",
	title: "线粒体比例阈值定为 15%",
	description: "小鼠脑组织单细胞质控口径",
	body: "经螳螂复核，小鼠脑组织样本线粒体比例过滤阈值采用 15%。",
	type: "project",
	author: "bot:analysis",
	authorKind: "bot",
	botId: "analysis",
	claim: "fact",
	legacy: false,
	reviewAs: "fact",
	externallyModified: false,
	userEdited: false,
	createdAt: 1700000000000,
	sources: [
		{ kind: "doi", ref: "10.1038/s41586-024-00001-x", label: "Nature 2024 QC" },
		{ kind: "handoff", ref: "h-qc-01", label: "螳螂复核 #01" },
	],
};

beforeEach(() => {
	vi.clearAllMocks();
});

afterEach(() => cleanup());

describe("B4a MemoryRow & MemoryLayer sources", () => {
	it("renders source chips on MemoryRow and invokes onPickSource on click", () => {
		const onPickSource = vi.fn();
		render(
			<MemoryRow
				entry={ENTRY}
				bots={[]}
				busy={false}
				onEdit={vi.fn()}
				onDelete={vi.fn()}
				onPickSource={onPickSource}
			/>,
		);
		const chips = screen.getAllByTestId("v2-kn-source-chip");
		expect(chips).toHaveLength(2);
		const first = chips[0];
		expect(first?.textContent).toContain("Nature 2024 QC");
		if (first) fireEvent.click(first);
		expect(onPickSource).toHaveBeenCalledWith(ENTRY.sources?.[0]);
	});

	it("calls window.pi.memoryFindBySource when clicking a source chip in MemoryLayer", async () => {
		pi.memoryFindBySource.mockResolvedValue([ENTRY]);
		const fakeView = {
			nav: { query: "" },
			memory: {
				cwd: "/work/sc",
				project: [ENTRY],
				global: [],
				total: 1,
				page: {
					entries: { projectAvailable: true, project: [ENTRY], global: [] },
					bots: [],
					busy: false,
					notice: null,
					actionError: null,
					loadError: null,
					reload: vi.fn(),
					create: vi.fn(),
					edit: vi.fn(),
					remove: vi.fn(),
					undo: vi.fn(),
					clear: vi.fn(),
					dismiss: vi.fn(),
				},
			},
		} as unknown as KnView;

		render(<MemoryLayer view={fakeView} />);
		const chip = screen.getAllByTestId("v2-kn-source-chip")[0];
		if (chip) fireEvent.click(chip);

		await waitFor(() =>
			expect(pi.memoryFindBySource).toHaveBeenCalledWith("/work/sc", {
				kind: "doi",
				ref: "10.1038/s41586-024-00001-x",
			}),
		);
	});
});
