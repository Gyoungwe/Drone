import type { TodoItem } from "@drone/shared";
import type { ReactNode } from "react";
import { CheckIcon } from "../../components/icons";
import { useT } from "../../i18n";
import type { ProcessStep, RunModel } from "./process-model";
import type { StepDetailRenderer } from "./SyncPanel";
import { stepStatusText, stepTitle } from "./step-text";

type T = ReturnType<typeof useT>;
type Mark = "done" | "active" | "waiting" | "pending" | "error";

/** 序号圆：完成 = 墨底对勾，进行中 = 墨线圈 + 序号，等你定 = 琥珀圈，未开始 = 灰底序号，失败 = 红圈 */
function Marker({ mark, n }: { mark: Mark; n: number }) {
	return (
		<span className={`v2-prog-mark is-${mark}`} aria-hidden="true">
			{mark === "done" ? <CheckIcon size={12} /> : mark === "error" ? "!" : n}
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

/** 展开后的明细：对象（路径 / 命令）、过程正文、输出。行上只留标题与耗时。 */
function StepDetail({ step, t }: { step: ProcessStep; t: T }) {
	return (
		<>
			{step.target && <span className="v2-sync-target">{step.target}</span>}
			{step.detail && (
				<pre className={`v2-code-block${step.kind === "thinking" ? " is-prose" : ""}`}>{step.detail}</pre>
			)}
			{step.output && (
				<>
					<span className="v2-step-detail-label">{t("message.v2.step.output")}</span>
					<pre className="v2-code-block">{step.output}</pre>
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
			<button type="button" className="v2-prog-row" aria-expanded={open} onClick={props.onToggle}>
				<Marker mark={mark} n={props.n} />
				<span className="v2-prog-text">{stepTitle(step, t)}</span>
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
 * 「进度」的内容：有任务清单（todo 工具）就列清单；没有就列本轮的步骤（点开看对象与输出，再点收起）。
 */
export function ProgressList(props: {
	todos: readonly TodoItem[];
	run: RunModel | null;
	focused: string | null;
	onToggleStep: (stepId: string, open: boolean) => void;
	renderers?: Partial<Record<ProcessStep["kind"], StepDetailRenderer>>;
	itemRef: (id: string) => (el: HTMLLIElement | null) => void;
	empty: ReactNode;
}) {
	const { run } = props;
	if (props.todos.length)
		return (
			<ol className="v2-prog" data-testid="v2-progress-todos">
				{props.todos.map((todo, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: 清单整表替换、内容可重复，序号就是它的身份
					<TodoRow key={`${i}:${todo.content}`} todo={todo} n={i + 1} />
				))}
			</ol>
		);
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
