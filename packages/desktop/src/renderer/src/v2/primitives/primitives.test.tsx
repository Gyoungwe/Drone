// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ActionChip,
	CountBadge,
	EditorialModal,
	EditorialSheet,
	FilterPillGroup,
	Fold,
	InlineBanner,
	MetaTag,
	PopoverCard,
	Segmented,
	Select,
	UnderlineTabs,
	V2Button,
} from "./index";

afterEach(() => {
	cleanup();
});

describe("V2 shared primitives — buttons, tabs & pills", () => {
	it("V2Button applies variant, size (including touch), and iconOnly classes", () => {
		const onClick = vi.fn();
		render(
			<V2Button variant="primary" size="touch" iconOnly aria-label="执行" onClick={onClick}>
				+
			</V2Button>,
		);
		const btn = screen.getByRole("button", { name: "执行" });
		expect(btn.className).toContain("v2-btn--primary");
		expect(btn.className).toContain("v2-btn--touch");
		expect(btn.className).toContain("is-icon-only");
		fireEvent.click(btn);
		expect(onClick).toHaveBeenCalledOnce();
	});

	it("UnderlineTabs supports click and ArrowRight/ArrowLeft keyboard navigation", () => {
		const onChange = vi.fn();
		render(
			<UnderlineTabs
				ariaLabel="知识库视图"
				value="knowledge"
				onChange={onChange}
				tabs={[
					{ id: "knowledge", label: "知识库", count: 12 },
					{ id: "wiki", label: "Wiki", count: 4 },
					{ id: "memory", label: "记忆" },
				]}
			/>,
		);
		const tabs = screen.getAllByRole("tab");
		const firstTab = tabs[0];
		if (!firstTab) throw new Error("expected first tab");
		expect(firstTab.getAttribute("aria-selected")).toBe("true");
		fireEvent.keyDown(firstTab, { key: "ArrowRight" });
		expect(onChange).toHaveBeenCalledWith("wiki");
		fireEvent.keyDown(firstTab, { key: "ArrowLeft" });
		expect(onChange).toHaveBeenCalledWith("memory");
	});
});

describe("V2 shared primitives — filter pills, chips & banners", () => {
	it("FilterPillGroup renders single-select radiogroup and multi-select pressed buttons", () => {
		const onToggle = vi.fn();
		const { rerender } = render(
			<FilterPillGroup
				mode="single"
				ariaLabel="分类"
				onToggle={onToggle}
				items={[
					{ id: "all", label: "全部", count: 5, active: true },
					{ id: "pdf", label: "PDF", count: 2, active: false },
				]}
			/>,
		);
		expect(screen.getByRole("radiogroup", { name: "分类" })).toBeTruthy();
		fireEvent.click(screen.getByRole("radio", { name: /PDF/ }));
		expect(onToggle).toHaveBeenCalledWith("pdf");

		rerender(
			<FilterPillGroup
				mode="multi"
				ariaLabel="模型"
				onToggle={onToggle}
				items={[{ id: "sonnet", label: "Sonnet", active: true }]}
			/>,
		);
		expect(screen.getByRole("button", { name: "Sonnet" }).getAttribute("aria-pressed")).toBe("true");
	});

	it("ActionChip, MetaTag, and CountBadge render semantic markup and interactive variants", () => {
		const onClick = vi.fn();
		render(
			<div>
				<ActionChip label="默认模型" caret active onClick={onClick} />
				<MetaTag tone="accent" onClick={onClick}>
					[[RNA-seq]]
				</MetaTag>
				<CountBadge count={7} tone="warn" ariaLabel="7 条待定" testId="cbadge-1" />
			</div>,
		);
		fireEvent.click(screen.getByRole("button", { name: "默认模型" }));
		fireEvent.click(screen.getByRole("button", { name: "[[RNA-seq]]" }));
		expect(onClick).toHaveBeenCalledTimes(2);
		expect(screen.getByTestId("cbadge-1").textContent).toContain("7");
	});
});

describe("V2 shared primitives — fold, popover & sheet", () => {
	it("Fold renders native details/summary, preserves uncontrolled toggle across rerenders, and InlineBanner sets status/alert role", () => {
		const onToggle = vi.fn();
		const { rerender } = render(
			<div>
				<Fold summary="高级设置" defaultOpen onToggle={onToggle} testId="fold-1">
					<p>折叠正文</p>
				</Fold>
				<InlineBanner tone="warn" title="注意" testId="banner-1">
					需要确认
				</InlineBanner>
				<InlineBanner tone="info" testId="banner-2">
					提示信息
				</InlineBanner>
			</div>,
		);
		const fold = screen.getByTestId("fold-1") as HTMLDetailsElement;
		expect(fold.tagName).toBe("DETAILS");
		expect(fold.open).toBe(true);
		fold.open = false;
		fireEvent(fold, new Event("toggle"));
		expect(onToggle).toHaveBeenCalledWith(false);
		rerender(
			<div>
				<Fold summary="高级设置 (更新)" defaultOpen onToggle={onToggle} testId="fold-1">
					<p>折叠正文</p>
				</Fold>
			</div>,
		);
		expect((screen.getByTestId("fold-1") as HTMLDetailsElement).open).toBe(false);
		expect(screen.queryByTestId("banner-1")).toBeNull();
	});

	it("InlineBanner maps warn/err to alert and info/ok to status", () => {
		render(
			<div>
				<InlineBanner tone="warn" title="注意" testId="banner-1">
					需要确认
				</InlineBanner>
				<InlineBanner tone="info" testId="banner-2">
					提示信息
				</InlineBanner>
			</div>,
		);
		expect(screen.getByTestId("banner-1").getAttribute("role")).toBe("alert");
		expect(screen.getByTestId("banner-2").getAttribute("role")).toBe("status");
	});

	it("PopoverCard sets native popover attribute and anchor positioning style", () => {
		render(
			<PopoverCard id="pop-1" mode="auto" anchorName="--trigger-1" placement="top-end" open testId="pop">
				浮层内容
			</PopoverCard>,
		);
		const pop = screen.getByTestId("pop");
		expect(pop.getAttribute("popover")).toBe("auto");
		expect(pop.getAttribute("data-placement")).toBe("top-end");
	});

	it("EditorialSheet renders native dialog with closedby=any and enhanced Segmented/Select work", () => {
		const onClose = vi.fn();
		const onSeg = vi.fn();
		const onSel = vi.fn();
		render(
			<EditorialSheet open onClose={onClose} ariaLabel="大浮层" testId="sheet-1">
				<Segmented
					label="视图"
					size="sm"
					fullWidth
					value="a"
					onChange={onSeg}
					options={[
						{ value: "a", label: "A", count: 3 },
						{ value: "b", label: "B" },
					]}
				/>
				<Select
					label="排序"
					size="sm"
					placeholder="请选择"
					value=""
					onChange={onSel}
					options={[{ value: "recent", label: "最近" }]}
				/>
			</EditorialSheet>,
		);
		const dialog = screen.getByTestId("sheet-1");
		expect(dialog.tagName).toBe("DIALOG");
		expect(dialog.getAttribute("closedby")).toBe("any");
		fireEvent.click(screen.getByRole("button", { name: /B/ }));
		expect(onSeg).toHaveBeenCalledWith("b");
		fireEvent.change(screen.getByRole("combobox", { name: "排序" }), { target: { value: "recent" } });
		expect(onSel).toHaveBeenCalledWith("recent");
	});
});

describe("V2 shared primitives — EditorialModal actions", () => {
	it("EditorialModal renders actions with V2Button destructive/secondary classes", () => {
		const onCancel = vi.fn();
		const onDelete = vi.fn();
		render(
			<EditorialModal
				open
				title="删除项目？"
				tone="err"
				onClose={onCancel}
				actions={[
					{ label: "取消", variant: "secondary", onClick: onCancel },
					{ label: "确认删除", variant: "destructive", onClick: onDelete },
				]}
			>
				<p>不可恢复</p>
			</EditorialModal>,
		);
		const cancelBtn = screen.getByRole("button", { name: "取消" });
		const deleteBtn = screen.getByRole("button", { name: "确认删除" });
		expect(cancelBtn.className).toContain("v2-btn--secondary");
		expect(deleteBtn.className).toContain("v2-btn--destructive");
		expect(deleteBtn.className).toContain("em-btn-destructive");
		fireEvent.click(deleteBtn);
		expect(onDelete).toHaveBeenCalledOnce();
	});
});
