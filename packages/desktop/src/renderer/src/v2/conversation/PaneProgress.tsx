import type { TodoItem } from "@drone/shared";
import { CheckIcon } from "../../components/icons";

type Mark = "done" | "active" | "pending";

/** 序号圆：完成 = 墨底对勾，进行中 = 墨线圈 + 序号，未开始 = 灰底序号 */
function Marker({ mark, n }: { mark: Mark; n: number }) {
	return (
		<span className={`v2-prog-mark is-${mark}`} aria-hidden="true">
			{mark === "done" ? <CheckIcon size={11} /> : n}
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

/** 任务清单（Done means / checklist）：放在右栏顶部 Task 区块展示 */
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
