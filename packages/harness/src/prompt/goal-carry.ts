import {
	isClearlyUnrelatedText,
	isContinuationPhrase,
	stripCapabilityInstructions,
} from "../router/route-carry.ts";
import { boundedText, contentText, record } from "./branch.ts";

const CANCEL_OR_CLEAR_RE =
	/^(?:取消|算了|不用做了|停止|中止|放弃|结束吧|先这样|不用了|cancel|abort|stop|never\s*mind)[！!。.\s]*$/iu;

const FILE_PATH_RE =
	/(?:^|[\s`'“(（[])([A-Za-z0-9_./-]+\.(?:png|svg|pdf|csv|tsv|xlsx|json|md|py|R|r|ipynb|txt|html|docx|pptx|tex|yaml|yml|ts|js))(?=[\s`'"”）,，。.;；:\]]|$)/gu;

export interface ResolvedObjective {
	objective: string;
	sourceEntryId?: string;
	inherited: boolean;
	cleared?: boolean;
}

export interface ProjectedBranchWork {
	pendingItems: string[];
	deliverables: string[];
	relevantFiles: string[];
	completedReview: boolean;
	completedDeliver: boolean;
}

export function isCancelOrClearPhrase(text: string): boolean {
	return CANCEL_OR_CLEAR_RE.test(text.trim());
}

export function isShortContinuationPrompt(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return true;
	const cleaned = stripCapabilityInstructions(trimmed);
	return isContinuationPhrase(cleaned.text) || (cleaned.explicitCapabilityRequest && !cleaned.text);
}

function userEntries(branch: readonly unknown[]): Array<{ id?: string; text: string }> {
	const list: Array<{ id?: string; text: string }> = [];
	for (const value of branch) {
		const entry = record(value);
		const msg = record(entry?.message) as { role?: unknown; content?: unknown } | undefined;
		if (entry?.type !== "message" || msg?.role !== "user") continue;
		const text = contentText(msg.content);
		if (!text) continue;
		list.push({ id: boundedText(entry.id, 120), text });
	}
	return list;
}

/**
 * Resolves the active research objective from branch history + optional incoming prompt.
 * Short continuations ("继续", "ok", etc.) inherit the latest unfinished substantive goal
 * and record its `sourceEntryId`; cancel phrases clear it; short replies never inherit approval.
 */
export function resolveBranchObjective(
	branch: readonly unknown[],
	incomingPrompt?: string,
): ResolvedObjective {
	const incoming = boundedText(incomingPrompt);
	if (incoming) {
		if (isCancelOrClearPhrase(incoming)) return { objective: "", inherited: false, cleared: true };
		if (!isShortContinuationPrompt(incoming) && !isClearlyUnrelatedText(incoming)) {
			return { objective: incoming, inherited: false };
		}
	}
	const users = userEntries(branch);
	if (users.length === 0) return { objective: "", inherited: false };
	const latest = users.at(-1);
	if (!incoming && latest && isCancelOrClearPhrase(latest.text)) {
		return { objective: "", inherited: false, cleared: true };
	}
	let sawShort = Boolean(incoming && isShortContinuationPrompt(incoming));
	for (let i = users.length - 1; i >= 0; i -= 1) {
		const item = users[i];
		if (!item) continue;
		if (isCancelOrClearPhrase(item.text)) return { objective: "", inherited: false, cleared: true };
		if (isShortContinuationPrompt(item.text) || isClearlyUnrelatedText(item.text)) {
			sawShort = true;
			continue;
		}
		return {
			objective: item.text,
			sourceEntryId: item.id,
			inherited: sawShort || Boolean(incoming),
		};
	}
	return { objective: "", inherited: false };
}

function extractPathsFromText(text: string, into: Set<string>): void {
	FILE_PATH_RE.lastIndex = 0;
	for (const match of text.matchAll(FILE_PATH_RE)) {
		const p = match[1]?.trim();
		if (p && p.length <= 200) into.add(p);
	}
}

function collectObjectPaths(value: unknown, into: Set<string>): void {
	if (!value || typeof value !== "object") return;
	const obj = value as Record<string, unknown>;
	for (const key of ["path", "file", "filePath", "targetPath"]) {
		if (typeof obj[key] === "string" && obj[key].trim()) into.add(obj[key].trim());
	}
	for (const key of ["files", "paths", "deliverables", "reviewedFiles"]) {
		const arr = obj[key];
		if (!Array.isArray(arr)) continue;
		for (const item of arr) {
			if (typeof item === "string" && item.trim()) into.add(item.trim());
			else if (item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string") {
				const p = (item as { path: string }).path.trim();
				if (p) into.add(p);
			}
		}
	}
}

function parseTodoText(text: string, pending: Set<string>): void {
	for (const rawLine of text.split(/\r?\n/u)) {
		const line = rawLine.trim();
		const m = line.match(/^(?:[-*]\s*)?\[\s\]\s*(.+)$/u);
		if (m?.[1]) {
			const item = boundedText(m[1], 140);
			if (item) pending.add(item);
		}
	}
}

function collectTaskMilestones(details: unknown, pending: Set<string>, files: Set<string>): void {
	const taskView = (details as { taskView?: { tasks?: unknown[] } } | undefined)?.taskView;
	if (!Array.isArray(taskView?.tasks)) return;
	for (const rawTask of taskView.tasks) {
		const task = rawTask as { milestones?: unknown[] } | undefined;
		if (!Array.isArray(task?.milestones)) continue;
		for (const rawM of task.milestones) {
			const m = rawM as { title?: unknown; state?: unknown; acceptance?: { path?: unknown } } | undefined;
			if (typeof m?.acceptance?.path === "string" && m.acceptance.path.trim()) {
				files.add(m.acceptance.path.trim());
			}
			if (m?.state !== "done" && m?.state !== "completed" && typeof m?.title === "string") {
				const title = boundedText(m.title, 140);
				if (title) pending.add(title);
			}
		}
	}
}

function applyTodoToolItems(details: unknown, todoPending: Set<string>): void {
	const items =
		(details as { items?: unknown[]; todos?: unknown[] } | undefined)?.items ??
		(details as { todos?: unknown[] } | undefined)?.todos;
	if (!Array.isArray(items)) return;
	todoPending.clear();
	for (const item of items) {
		const t = item as { status?: unknown; done?: unknown; title?: unknown; content?: unknown } | undefined;
		const done = t?.done === true || t?.status === "completed" || t?.status === "done";
		const label = boundedText(t?.title ?? t?.content, 140);
		if (!done && label) todoPending.add(label);
	}
}

/** Projects real unfinished todos, deliverables, subagent status, and file refs from branch entries. */
export function projectBranchWorkState(branch: readonly unknown[], objective?: string): ProjectedBranchWork {
	const todoPending = new Set<string>();
	const taskPending = new Set<string>();
	const deliverables = new Set<string>();
	const files = new Set<string>();
	let completedReview = false;
	let completedDeliver = false;

	if (objective) extractPathsFromText(objective, files);

	for (const value of branch) {
		const entry = record(value);
		if (!entry) continue;
		if (entry.type === "custom" || entry.type === "custom_message") {
			const customType = typeof entry.customType === "string" ? entry.customType : "";
			if (customType === "todo-reminder") {
				const text = typeof entry.content === "string" ? entry.content : (contentText(entry.content) ?? "");
				parseTodoText(text, todoPending);
			} else if (customType === "drone-task-status" || customType.startsWith("plugin-notice:")) {
				collectTaskMilestones(entry.details ?? entry.data, taskPending, files);
			} else if (customType === "drone-subagent-result") {
				const details = (entry.details ?? entry.data) as { status?: unknown; verdict?: unknown } | undefined;
				if (
					details?.status === "completed" ||
					details?.status === "succeeded" ||
					details?.verdict === "pass"
				) {
					completedReview = true;
				}
				collectObjectPaths(entry.details ?? entry.data, files);
			}
			continue;
		}
		const msg = record(entry.message) as
			| { role?: unknown; toolName?: unknown; isError?: unknown; content?: unknown; details?: unknown }
			| undefined;
		if (entry.type !== "message" || !msg) continue;
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				const b = block as { type?: unknown; name?: unknown; arguments?: unknown } | null;
				if (b?.type === "toolCall") collectObjectPaths(b.arguments, files);
			}
		} else if (msg.role === "toolResult" && typeof msg.toolName === "string") {
			const ok = msg.isError !== true;
			collectObjectPaths(msg.details, files);
			if (msg.toolName === "deliver_files" && ok) {
				completedDeliver = true;
				const beforeSize = deliverables.size;
				collectObjectPaths(msg.details, deliverables);
				if (deliverables.size === beforeSize) {
					const text = contentText(msg.content, 200);
					if (text) extractPathsFromText(text, deliverables);
				}
			} else if ((msg.toolName === "subagent" || msg.toolName === "bot_dispatch") && ok) {
				const details = msg.details as { status?: unknown; state?: unknown } | undefined;
				if (details?.status === "completed" || details?.state === "finished") completedReview = true;
			} else if ((msg.toolName === "todo" || msg.toolName === "manage_task") && ok) {
				applyTodoToolItems(msg.details, todoPending);
			}
		}
	}

	return {
		pendingItems: [...new Set([...taskPending, ...todoPending])].slice(0, 8),
		deliverables: [...deliverables].slice(0, 8),
		relevantFiles: [...files].slice(0, 8),
		completedReview,
		completedDeliver,
	};
}
