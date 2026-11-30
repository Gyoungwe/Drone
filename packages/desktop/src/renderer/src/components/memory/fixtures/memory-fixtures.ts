import type { MemoryEntryRef, MemoryEntryView, MemoryRevisionView, PiApi } from "@drone/shared";
import { vi } from "vitest";
import { bot } from "../../bots/fixtures/bot-fixtures";
import { refKey } from "../memory-format";

const T0 = Date.UTC(2026, 10, 29, 14, 30);

/** 一条记忆（默认：本项目、观察、审核 bot 记的判断）。 */
export function memoryEntry(id: number, overrides: Partial<MemoryEntryView> = {}): MemoryEntryView {
	const layer = overrides.layer ?? "project";
	const ref: MemoryEntryRef = overrides.ref ?? { layer, kind: "observation", id };
	return {
		ref,
		layer,
		kind: ref.kind,
		title: `第 ${id} 条`,
		description: "",
		body: `第 ${id} 条的内容`,
		type: "note",
		author: "bot:review",
		authorKind: "bot",
		botId: "review",
		claim: "judgment",
		legacy: false,
		reviewAs: "judgment",
		externallyModified: false,
		userEdited: false,
		createdAt: T0 + id * 60_000,
		...overrides,
	};
}

/** 早晨场景的记忆：本项目四种作者各一条 + 一条被外部改过；通用层一条你记的事实、一条文件型早期记录。 */
export function morningMemory(): { project: MemoryEntryView[]; global: MemoryEntryView[] } {
	return {
		project: [
			memoryEntry(1, { title: "批次效应不显著", body: "批次效应不显著，可以不校正。" }),
			memoryEntry(2, {
				title: "对照组 3 个样本",
				author: "user",
				authorKind: "user",
				botId: undefined,
				claim: "fact",
				reviewAs: "fact",
			}),
			memoryEntry(3, {
				title: "运行了差异表达",
				author: "system",
				authorKind: "system",
				botId: undefined,
				claim: null,
				reviewAs: "judgment",
			}),
			memoryEntry(4, {
				title: "参考注释第 110 版",
				author: null,
				authorKind: "legacy",
				botId: undefined,
				claim: null,
				legacy: true,
				reviewAs: "judgment",
			}),
			memoryEntry(5, {
				title: "S5 已剔除",
				author: "bot:analysis",
				botId: "analysis",
				claim: "fact",
				reviewAs: "fact",
				externallyModified: true,
			}),
		],
		global: [
			memoryEntry(6, {
				layer: "global",
				title: "偏好 Ensembl 注释",
				author: "user",
				authorKind: "user",
				botId: undefined,
				claim: "fact",
				reviewAs: "fact",
			}),
			memoryEntry(0, {
				layer: "global",
				ref: { layer: "global", kind: "file", file: "feedback_style.md" },
				kind: "file",
				title: "写作风格",
				description: "回答用中文",
				author: null,
				authorKind: "legacy",
				botId: undefined,
				claim: null,
				legacy: true,
				createdAt: undefined,
			}),
		],
	};
}

const sameRef = (a: MemoryEntryRef, b: MemoryEntryRef) => refKey(a) === refKey(b);

const entryRefText = (ref: MemoryEntryRef) => (ref.kind === "file" ? ref.file : String(ref.id));

/** 模拟的 window.pi 记忆方法：改、删、撤销、清空都留改动记录，撤销把改动前内容放回去。 */
/** 模拟宿主的记忆状态：两层条目与改动记录。 */
function memoryStore(initial: ReturnType<typeof morningMemory>) {
	const state = {
		project: [...initial.project],
		global: [...initial.global],
		revisions: [] as Array<MemoryRevisionView & { before: MemoryEntryView | null }>,
		fail: null as string | null,
	};
	const all = () => [...state.project, ...state.global];
	const put = (entry: MemoryEntryView) => {
		const list = entry.layer === "global" ? state.global : state.project;
		const index = list.findIndex((item) => sameRef(item.ref, entry.ref));
		if (index >= 0) list[index] = entry;
		else list.push(entry);
	};
	const drop = (ref: MemoryEntryRef) => {
		state.project = state.project.filter((item) => !sameRef(item.ref, ref));
		state.global = state.global.filter((item) => !sameRef(item.ref, ref));
	};
	const record = (
		entry: MemoryEntryView,
		action: MemoryRevisionView["action"],
		before: MemoryEntryView | null,
		extra: Partial<MemoryRevisionView> = {},
	) => {
		const id = state.revisions.length + 1;
		state.revisions.unshift({
			id,
			layer: entry.layer,
			entryKind: entry.kind,
			entryRef: entryRefText(entry.ref),
			actor: "user",
			actorKind: "user",
			action,
			at: T0 + 3_600_000 + id,
			undoable: true,
			notUndoableReason: null,
			summary: null,
			undoOf: null,
			before,
			...extra,
		});
		return id;
	};
	const guard = () => {
		if (state.fail) throw new Error(`Error invoking remote method 'memory:x': Error: ${state.fail}`);
	};
	return { state, all, put, drop, record, guard };
}

/** 清空本项目的观察，留一条不能撤销的汇总记录。 */
function clearObservations(state: ReturnType<typeof memoryStore>["state"]) {
	const cleared = state.project.filter((item) => item.kind === "observation").length;
	state.project = state.project.filter((item) => item.kind !== "observation");
	const id = state.revisions.length + 1;
	state.revisions.unshift({
		id,
		layer: "project",
		entryKind: "project",
		entryRef: "p1",
		actor: "user",
		actorKind: "user",
		action: "clear",
		at: T0 + 7_200_000,
		undoable: false,
		notUndoableReason: "clear-not-undoable",
		summary: JSON.stringify({ cleared }),
		undoOf: null,
		before: null,
	});
	return { cleared, revisionId: id };
}

export function memoryBridge(initial = morningMemory()) {
	const { state, all, put, drop, record, guard } = memoryStore(initial);
	return {
		memoryState: state,
		listBots: vi.fn<PiApi["listBots"]>(async () => [
			bot("review", { name: "审核", avatar: "mantis" }),
			bot("analysis", { name: "分析", avatar: "beetle" }),
		]),
		memoryEntries: vi.fn<PiApi["memoryEntries"]>(async (cwd) => ({
			projectAvailable: cwd !== null,
			project: cwd === null ? null : [...state.project],
			global: [...state.global],
		})),
		memoryRevisions: vi.fn<PiApi["memoryRevisions"]>(async (_cwd, { offset = 0, limit = 50 }) => ({
			total: state.revisions.length,
			items: state.revisions.slice(offset, offset + limit).map(({ before: _before, ...view }) => view),
		})),
		memoryEdit: vi.fn<PiApi["memoryEdit"]>(async (_cwd, ref, patch) => {
			guard();
			const before = all().find((item) => sameRef(item.ref, ref));
			if (!before) throw new Error("memory m:1 not found in this project layer");
			put({
				...before,
				...patch,
				claim: patch.claim ?? before.claim,
				userEdited: before.authorKind !== "user",
			});
			return { revisionId: record(before, "edit", before) };
		}),
		memoryDelete: vi.fn<PiApi["memoryDelete"]>(async (_cwd, ref) => {
			guard();
			const before = all().find((item) => sameRef(item.ref, ref));
			if (!before) return { removed: false };
			drop(ref);
			record(before, "delete", before);
			return { removed: true };
		}),
		memoryUndo: vi.fn<PiApi["memoryUndo"]>(async (_cwd, revisionId) => {
			guard();
			const revision = state.revisions.find((item) => item.id === revisionId);
			if (!revision) throw new Error(`memory-revision-not-found: ${revisionId}`);
			if (!revision.undoable) throw new Error(`memory-not-undoable: ${revision.notUndoableReason}`);
			if (revision.before) put(revision.before);
			const target = revision.before ?? memoryEntry(0);
			return { revisionId: record(target, "undo", null, { undoOf: revisionId }) };
		}),
		memoryClearProject: vi.fn<PiApi["memoryClearProject"]>(async () => clearObservations(state)),
	};
}

/** 一条改动前内容太长、不能撤销的改动记录。 */
export function tooLargeRevision(bridge: ReturnType<typeof memoryBridge>) {
	bridge.memoryState.revisions.unshift({
		id: 99,
		layer: "project",
		entryKind: "observation",
		entryRef: "1",
		actor: "user",
		actorKind: "user",
		action: "edit",
		at: Date.UTC(2026, 10, 29, 20),
		undoable: false,
		notUndoableReason: "before-too-large",
		summary: null,
		undoOf: null,
		before: null,
	});
}
