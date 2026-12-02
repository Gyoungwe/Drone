import { type ReactNode, useEffect, useMemo, useRef } from "react";
import { useT } from "../../i18n";
import { ProgressList } from "./PaneProgress";
import { ContextList, Fold, FoldersTree } from "./PaneSections";
import { contextMemories, outputFolders, uploadedImages } from "./pane-model";
import type { ProcessStep, RunModel, StepKind } from "./process-model";
import { usePaneContext } from "./use-pane-context";
import "./sync-panel.css";

/** 按种类自定义竖版详情（原型 customRenderers）：插件可为自己的步骤种类提供可视化 */
export type StepDetailRenderer = (step: ProcessStep, run: RunModel) => ReactNode;

/** 跟随时滚到进行中的步骤（同一步只滚一次） */
function useFollowScroll(focusedId: string | null, autoSync: boolean) {
	const items = useRef<Record<string, HTMLLIElement | null>>({});
	const last = useRef<string | null>(null);
	useEffect(() => {
		if (!autoSync || !focusedId || last.current === focusedId) return;
		last.current = focusedId;
		items.current[focusedId]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
	}, [focusedId, autoSync]);
	return (id: string) => (el: HTMLLIElement | null) => {
		items.current[id] = el;
	};
}

export interface SyncPanelProps {
	run: RunModel | null;
	focusedStepId: string | null;
	autoSync: boolean;
	onToggleAutoSync: (next: boolean) => void;
	/** 对话里「在边栏展开」：定位并展开那一步 */
	onFocusStep: (stepId: string) => void;
	/** 点步骤行：展开着就收起，没展开就展开（open = 点之前是否展开，跟随中自动展开的也算） */
	onToggleStep: (stepId: string, open: boolean) => void;
	renderers?: Partial<Record<StepKind, StepDetailRenderer>>;
}

/**
 * 右侧「边栏」：三节可折叠——进度（任务清单，没有清单就是本轮步骤）、工作目录（项目说明 + 本会话交付的文件按文件夹）、
 * 上下文（上传的图片、进上下文的记忆）。状态与百分比已在会话顶栏，这里不重复；「跟随」只在运行时出现。
 */
export function SyncPanel({
	run,
	focusedStepId,
	autoSync,
	onToggleAutoSync,
	onToggleStep,
	renderers,
}: SyncPanelProps) {
	const t = useT();
	const ctx = usePaneContext();
	const steps = run?.steps ?? [];
	const running = run?.state === "running" || run?.state === "waiting";
	const live = steps.findLast((s) => s.status === "active")?.id ?? null;
	const focused = autoSync ? (live ?? focusedStepId) : focusedStepId;
	const itemRef = useFollowScroll(focused, autoSync);
	const folders = useMemo(() => outputFolders(ctx.deliveries, ctx.cwd), [ctx.deliveries, ctx.cwd]);
	const uploads = useMemo(() => uploadedImages(ctx.messages), [ctx.messages]);
	const follow = running && !ctx.todos.length && (
		<button
			type="button"
			className={`v2-follow${autoSync ? " is-on" : ""}`}
			onClick={() => onToggleAutoSync(!autoSync)}
		>
			{autoSync ? t("message.v2.panel.follow") : t("message.v2.panel.resume")}
		</button>
	);
	return (
		<section className="v2-sync" data-testid="v2-sync-panel" aria-label={t("message.v2.panel.title")}>
			<Fold title={t("message.v2.panel.progress")} tool={follow} testId="v2-pane-progress">
				<ProgressList
					todos={ctx.todos}
					run={run}
					focused={focused}
					onToggleStep={onToggleStep}
					renderers={renderers}
					itemRef={itemRef}
					empty={t("message.v2.panel.noSteps")}
				/>
			</Fold>
			<Fold title={t("message.v2.panel.folders")} testId="v2-pane-folders">
				<FoldersTree cwd={ctx.cwd} instructions={ctx.instructions} folders={folders} />
			</Fold>
			<Fold title={t("message.v2.panel.context")} testId="v2-pane-context">
				<ContextList uploads={uploads} memories={contextMemories(ctx.memory)} />
			</Fold>
		</section>
	);
}
