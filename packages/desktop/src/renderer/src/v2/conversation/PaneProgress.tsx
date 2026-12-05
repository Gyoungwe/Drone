import type { TodoItem } from "@drone/shared";
import type { ReactNode } from "react";
import { CheckIcon } from "../../components/icons";
import { useT } from "../../i18n";
import type { ProcessStep, RunModel } from "./process-model";
import { StepKindChip } from "./StepKindChip";
import type { StepDetailRenderer } from "./SyncPanel";
import { stepStatusText, stepTitle } from "./step-text";

type T = ReturnType<typeof useT>;
type Mark = "done" | "active" | "waiting" | "pending" | "error";

/** 序号圆：完成 = 墨底对勾，进行中 = 墨线圈 + 序号，等你定 = 琥珀圈，未开始 = 灰底序号，失败 = 红圈 */
function Marker({ mark, n }: { mark: Mark; n: number }) {
	return (
		<span className={`v2-prog-mark is-${mark}`} aria-hidden="true">
			{mark === "done" ? <CheckIcon size={11} /> : mark === "error" ? "!" : n}
		</span>
	);
}

function TodoRow({ todo, n }: { todo: TodoItem; n: number }) {
	const mark: Mark =
		todo.status === "completed" ? "done" : todo.status === "in_progress" ? "active" : "pending";
	return (
		<li className={`v2-prog-row is-${mark}`}>
			<Marker mark={mark} n={n} />
			<span className="v2-prog-text">{todo.content}</span>
		</li>
	);
}

function keyedTodos(todos: readonly TodoItem[]): Array<{ key: string; todo: TodoItem; n: number }> {
	const seen = new Map<string, number>();
	return todos.map((todo, idx) => {
		const count = seen.get(todo.content) ?? 0;
		seen.set(todo.content, count + 1);
		return { key: `${todo.content}#${count}`, todo, n: idx + 1 };
	});
}

/** 任务清单（Done means / checklist）：放在顶部主卡中优先展示 */
export function TodoChecklist({ todos }: { todos: readonly TodoItem[] }) {
	if (!todos.length) return null;
	return (
		<ol className="v2-prog" data-testid="v2-progress-todos">
			{keyedTodos(todos).map(({ key, todo, n }) => (
				<TodoRow key={key} todo={todo} n={n} />
			))}
		</ol>
	);
}

/** 展开后的明细：对象（路径 / 命令）、过程正文、输出；所有代码块严格限高滚动与折行，不撑破宽。 */
function StepDetail({ step, t }: { step: ProcessStep; t: T }) {
	return (
		<>
			{step.target && <span className="v2-sync-target">{step.target}</span>}
			{step.detail && (
				<pre className={`v2-sync-code${step.kind === "thinking" ? " is-prose" : ""}`}>{step.detail}</pre>
			)}
			{step.output && (
				<>
					<span className="v2-step-detail-label">{t("message.v2.step.output")}</span>
					<pre className="v2-sync-code">{step.output}</pre>
				</>
			)}
		</>
	);
}

function StepRow(props: {
	step: ProcessStep;
	n: number;
	run: RunModel;
	open: boolean;
	onToggle: () => void;
	render?: StepDetailRenderer;
	itemRef: (el: HTMLLIElement | null) => void;
}) {
	const t = useT();
	const { step, run, open } = props;
	const mark: Mark =
		run.state === "waiting" && step.status === "active"
			? "waiting"
			: step.status === "active"
				? "active"
				: step.status;
	return (
		<li
			ref={props.itemRef}
			className={`v2-prog-item is-${mark}`}
			data-testid="v2-sync-step"
			data-focused={open}
		>
			<button type="button" className="v2-prog-row is-compact" aria-expanded={open} onClick={props.onToggle}>
				<Marker mark={mark} n={props.n} />
				<StepKindChip kind={step.kind} />
				<span className="v2-prog-main">
					<span className="v2-prog-text">{stepTitle(step, t)}</span>
					{step.target && <span className="v2-prog-target">{step.target}</span>}
				</span>
				<span className="v2-prog-meta">{stepStatusText(step, run.state, t)}</span>
			</button>
			{open && (
				<div className={`v2-sync-detail is-${mark}`}>
					{props.render ? props.render(step, run) : <StepDetail step={step} t={t} />}
				</div>
			)}
		</li>
	);
}

/**
 * 紧凑单行步骤列表：默认折叠细节（无原始 JSON 墙），点单行按需展开参数与输出。
 */
export function ProgressList(props: {
	todos: readonly TodoItem[];
	run: RunModel | null;
	focused: string | null;
	onToggleStep: (stepId: string, open: boolean) => void;
	renderers?: Partial<Record<ProcessStep["kind"], StepDetailRenderer>>;
	itemRef: (id: string) => (el: HTMLLIElement | null) => void;
	empty: ReactNode;
	hideTodos?: boolean;
}) {
	const { run } = props;
	if (!props.hideTodos && props.todos.length) return <TodoChecklist todos={props.todos} />;
	if (!run?.steps.length) return <p className="v2-sync-empty">{props.empty}</p>;
	return (
		<ol className="v2-prog">
			{run.steps.map((step, i) => (
				<StepRow
					key={step.id}
					step={step}
					n={i + 1}
					run={run}
					open={props.focused === step.id}
					onToggle={() => props.onToggleStep(step.id, props.focused === step.id)}
					render={props.renderers?.[step.kind]}
					itemRef={props.itemRef(step.id)}
				/>
			))}
		</ol>
	);
}
