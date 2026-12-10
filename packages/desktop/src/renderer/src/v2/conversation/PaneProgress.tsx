import type { TodoItem } from "@drone/shared";
import { useState } from "react";
import { CheckIcon } from "../../components/icons";
import { useT } from "../../i18n";
import { V2Button } from "../primitives";

const DEFAULT_VISIBLE_TODOS = 4;

type Mark = "done" | "active" | "pending";

/** 序号圆：完成 = 墨底对勾，进行中 = 墨线圈 + 序号，未开始 = 灰底序号 */
function Marker({ mark, n }: { mark: Mark; n: number }) {
	return (
		<span className={`v2-prog-mark is-${mark}`} aria-hidden="true">
			{mark === "done" ? (
				<CheckIcon size={11} />
			) : mark === "active" ? (
				<span className="v2-prog-active-indicator" />
			) : (
				n
			)}
		</span>
	);
}

function TodoRow({ todo, n }: { todo: TodoItem; n: number }) {
	const t = useT();
	const mark: Mark =
		todo.status === "completed" ? "done" : todo.status === "in_progress" ? "active" : "pending";
	const label = todo.content.length > 56 ? `${todo.content.slice(0, 55)}…` : todo.content;
	const status =
		todo.status === "completed"
			? t("message.v2.panel.todoDone")
			: todo.status === "in_progress"
				? t("message.v2.panel.todoActive")
				: t("message.v2.panel.todoPending");
	return (
		<li className={`v2-prog-row is-${mark}`} title={todo.content} aria-label={`${label} · ${status}`}>
			<Marker mark={mark} n={n} />
			<span className="v2-prog-text">{label}</span>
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

/** 任务清单（Done means / checklist）：放在右栏顶部 Task 区块展示 */
export function TodoChecklist({ todos }: { todos: readonly TodoItem[] }) {
	const t = useT();
	const [showAll, setShowAll] = useState(false);
	if (!todos.length) return null;
	const items = showAll ? keyedTodos(todos) : keyedTodos(todos).slice(0, DEFAULT_VISIBLE_TODOS);
	return (
		<>
			<ol className="v2-prog" data-testid="v2-progress-todos">
				{items.map(({ key, todo, n }) => (
					<TodoRow key={key} todo={todo} n={n} />
				))}
			</ol>
			{todos.length > DEFAULT_VISIBLE_TODOS && (
				<V2Button
					variant="ghost"
					size="xs"
					className="v2-prog-expand"
					aria-expanded={showAll}
					onClick={() => setShowAll((current) => !current)}
				>
					{showAll
						? t("message.v2.panel.todoHide")
						: t("message.v2.panel.todoShowAll", { count: todos.length })}
				</V2Button>
			)}
		</>
	);
}
