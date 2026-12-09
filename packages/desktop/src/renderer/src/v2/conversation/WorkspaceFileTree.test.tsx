// @vitest-environment jsdom
import type { DeliveredFile, WorkspaceDirListing } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useUiStore } from "../../stores/ui";
import { useWorkspaceTree } from "./use-workspace-tree";
import { WorkspaceFileTree } from "./WorkspaceFileTree";

function Harness({
	cwd,
	deliveredFiles = [],
	refreshSignal,
}: {
	cwd: string | null;
	deliveredFiles?: readonly DeliveredFile[];
	refreshSignal?: string;
}) {
	const tree = useWorkspaceTree(cwd, refreshSignal);
	return (
		<div>
			<button type="button" data-testid="trigger-refresh" onClick={tree.refresh}>
				refresh
			</button>
			<WorkspaceFileTree cwd={cwd} deliveredFiles={deliveredFiles} tree={tree} />
		</div>
	);
}

const originalPi = (globalThis as { pi?: unknown }).pi;

function stubListWorkspaceDir(
	impl: (input: { cwd: string; subPath?: string }) => Promise<WorkspaceDirListing>,
) {
	const listWorkspaceDir = vi.fn(impl);
	vi.stubGlobal("pi", { listWorkspaceDir });
	return listWorkspaceDir;
}

function resetEnv() {
	useI18nStore.setState({ language: "zh" });
	useUiStore.setState({ resourcePreview: null });
}

function cleanupEnv() {
	cleanup();
	vi.useRealTimers();
	vi.stubGlobal("pi", originalPi);
	useUiStore.setState({ resourcePreview: null });
}

function makeProjectListing(cwd: string, subPath?: string): WorkspaceDirListing {
	if (!subPath) {
		return {
			root: cwd,
			dir: cwd,
			entries: [
				{ name: "results", path: `${cwd}/results`, relativePath: "results", kind: "dir" },
				{
					name: "README.md",
					path: `${cwd}/README.md`,
					relativePath: "README.md",
					kind: "file",
					ext: "MD",
					isImage: false,
				},
			],
			truncated: false,
			totalCount: 2,
		};
	}
	return {
		root: cwd,
		dir: `${cwd}/${subPath}`,
		entries: [
			{
				name: "figure1.png",
				path: `${cwd}/results/figure1.png`,
				relativePath: "results/figure1.png",
				kind: "file",
				ext: "PNG",
				isImage: true,
			},
		],
		truncated: false,
		totalCount: 1,
	};
}

describe("WorkspaceFileTree lazy loading & delivery badges", () => {
	beforeEach(resetEnv);
	afterEach(cleanupEnv);

	it("loads root on mount, lazy-loads subdir on click, marks delivered files, and previews on click", async () => {
		const listMock = stubListWorkspaceDir(async ({ cwd, subPath }) => makeProjectListing(cwd, subPath));
		const delivered: DeliveredFile[] = [{ path: "/work/proj/results/figure1.png", title: "主图 1" }];
		render(<Harness cwd="/work/proj" deliveredFiles={delivered} />);

		expect(await screen.findByText("README.md")).toBeTruthy();
		expect(listMock).toHaveBeenCalledTimes(1);
		expect(listMock).toHaveBeenCalledWith({ cwd: "/work/proj" });
		expect(screen.getByTestId("v2-wft-pinned").textContent).toContain("主图 1");
		expect(screen.getByTestId("v2-wft-pinned").textContent).toContain("已交付");

		fireEvent.click(screen.getByRole("button", { name: "results" }));
		expect(await screen.findByText("figure1.png")).toBeTruthy();
		expect(listMock).toHaveBeenCalledWith({ cwd: "/work/proj", subPath: "results" });
		expect(screen.queryByTestId("v2-wft-pinned")).toBeNull();

		const figBtn = screen.getByRole("button", { name: /figure1\.png/ });
		expect(figBtn.textContent).toContain("已交付");
		fireEvent.click(figBtn);
		expect(useUiStore.getState().resourcePreview).toMatchObject({ cwd: "/work/proj", label: "主图 1" });
	});
});

describe("WorkspaceFileTree refresh", () => {
	beforeEach(resetEnv);
	afterEach(cleanupEnv);

	it("refreshes expanded directories in place on manual refresh and refreshSignal changes", async () => {
		let round = 1;
		const listMock = stubListWorkspaceDir(async ({ cwd, subPath }) => {
			if (!subPath) {
				return {
					root: cwd,
					dir: cwd,
					entries: [{ name: "src", path: `${cwd}/src`, relativePath: "src", kind: "dir" }],
					truncated: false,
					totalCount: 1,
				};
			}
			const files = [
				{
					name: "a.ts",
					path: `${cwd}/src/a.ts`,
					relativePath: "src/a.ts",
					kind: "file" as const,
					ext: "TS",
					isImage: false,
				},
				...(round > 1
					? [
							{
								name: "b.ts",
								path: `${cwd}/src/b.ts`,
								relativePath: "src/b.ts",
								kind: "file" as const,
								ext: "TS",
								isImage: false,
							},
						]
					: []),
			];
			return { root: cwd, dir: `${cwd}/src`, entries: files, truncated: false, totalCount: files.length };
		});

		const { rerender } = render(<Harness cwd="/work/proj" refreshSignal="running:1" />);
		fireEvent.click(await screen.findByRole("button", { name: "src" }));
		expect(await screen.findByText("a.ts")).toBeTruthy();

		round = 2;
		fireEvent.click(screen.getByTestId("trigger-refresh"));
		expect(await screen.findByText("b.ts")).toBeTruthy();
		expect(screen.getByRole("button", { name: "src" }).getAttribute("aria-expanded")).toBe("true");

		const callsBefore = listMock.mock.calls.length;
		rerender(<Harness cwd="/work/proj" refreshSignal="done:2" />);
		await waitFor(() => expect(listMock.mock.calls.length).toBeGreaterThanOrEqual(callsBefore + 2));
		expect(screen.getByRole("button", { name: "src" }).getAttribute("aria-expanded")).toBe("true");
	});
});

describe("WorkspaceFileTree truncation & empty states", () => {
	beforeEach(resetEnv);
	afterEach(cleanupEnv);

	it("renders truncation notice and empty directory state", async () => {
		stubListWorkspaceDir(async ({ cwd }) => ({
			root: cwd,
			dir: cwd,
			entries: [
				{
					name: "item-1.txt",
					path: `${cwd}/item-1.txt`,
					relativePath: "item-1.txt",
					kind: "file",
					ext: "TXT",
					isImage: false,
				},
			],
			truncated: true,
			totalCount: 250,
		}));

		const { rerender } = render(<Harness cwd="/work/large" />);
		expect(await screen.findByTestId("v2-wft-truncated")).toBeTruthy();
		expect(screen.getByTestId("v2-wft-truncated").textContent).toContain("250");

		stubListWorkspaceDir(async ({ cwd }) => ({
			root: cwd,
			dir: cwd,
			entries: [],
			truncated: false,
			totalCount: 0,
		}));
		await act(async () => {
			rerender(<Harness cwd="/work/empty" />);
		});
		expect(await screen.findByText("工作目录暂无文件")).toBeTruthy();
	});
});
