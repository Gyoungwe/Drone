import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
	CalendarDeleteResult,
	CalendarItem,
	CalendarItemPriority,
	CalendarItemSource,
	CalendarItemsFilter,
	ReminderItem,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { JsonStore } from "../json-store";
import { foldProjectPath } from "../project/project-path";
import { droneDir } from "../storage/drone-dir";

export const CALENDAR_FILE = "calendar-reminders.json";
export const MAX_CALENDAR_ITEMS = 1000;
export const MAX_CALENDAR_TITLE_LENGTH = 200;
export const MAX_CALENDAR_NOTES_LENGTH = 4000;
const CONTROL_RE = /\p{Cc}/u;
const SAFE_COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|[a-zA-Z][a-zA-Z0-9-]{0,23})$/u;
const PRIORITIES = new Set<CalendarItemPriority>(["low", "medium", "high"]);

const hasBadNotesCtrl = (s: string): boolean => {
	for (let i = 0; i < s.length; i += 1) {
		const c = s.charCodeAt(i);
		if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0x7f) return true;
	}
	return false;
};

const Base = {
	id: Type.String({ minLength: 1, maxLength: 128 }),
	title: Type.String({ minLength: 1, maxLength: MAX_CALENDAR_TITLE_LENGTH }),
	notes: Type.Optional(Type.String({ maxLength: MAX_CALENDAR_NOTES_LENGTH })),
	projectDir: Type.Optional(Type.String({ maxLength: 1024 })),
	source: Type.Union([Type.Literal("user"), Type.Literal("bot")]),
	createdAt: Type.Number(),
	updatedAt: Type.Number(),
};
const Ev = Type.Object(
	{
		...Base,
		kind: Type.Literal("event"),
		startAt: Type.Number(),
		endAt: Type.Number(),
		allDay: Type.Optional(Type.Boolean()),
		color: Type.Optional(Type.String({ maxLength: 32 })),
	},
	{ additionalProperties: false },
);
const Rm = Type.Object(
	{
		...Base,
		kind: Type.Literal("reminder"),
		dueAt: Type.Number(),
		completed: Type.Boolean(),
		priority: Type.Optional(Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")])),
	},
	{ additionalProperties: false },
);
const StateSchema = Type.Object(
	{ v: Type.Literal(1), items: Type.Array(Type.Union([Ev, Rm])) },
	{ additionalProperties: false },
);
type CalendarState = Static<typeof StateSchema>;

export class CalendarStoreError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "CalendarStoreError";
	}
}

const emptyState = (): CalendarState => ({ v: 1, items: [] });
const fail = (code: string, msg: string): never => {
	throw new CalendarStoreError(code, msg);
};
const parseState = (raw: string): CalendarState => {
	const value: unknown = JSON.parse(raw);
	if (!Check(StateSchema, value) || value.items.length > MAX_CALENDAR_ITEMS)
		throw new Error("Invalid calendar-reminders store");
	return value;
};
const asMs = (raw: unknown, label: string): number =>
	typeof raw === "number" && Number.isFinite(raw)
		? Math.trunc(raw)
		: fail("INVALID_ARGS", `${label} must be a finite timestamp`);
const asBool = (raw: unknown, label: string): boolean =>
	typeof raw === "boolean" ? raw : fail("INVALID_ARGS", `${label} must be a boolean`);
const asObj = (raw: unknown, label: string): Record<string, unknown> =>
	raw && typeof raw === "object" && !Array.isArray(raw)
		? (raw as Record<string, unknown>)
		: fail("INVALID_ARGS", `${label} must be an object`);
const reqId = (raw: unknown): string =>
	(typeof raw === "string" ? raw.trim() : "") || fail("INVALID_ARGS", "Item id is required");
const opt = <T>(val: unknown, prev: T | undefined, norm: (v: unknown) => T | undefined) =>
	val === null ? undefined : val !== undefined ? norm(val) : prev;

const normStr = (raw: unknown, max: number, label: string, multiline = false): string => {
	const bad = typeof raw !== "string" || (multiline ? hasBadNotesCtrl(raw) : CONTROL_RE.test(raw));
	if (bad) fail("INVALID_ARGS", `Invalid ${label}`);
	const out = multiline ? (raw as string) : (raw as string).trim();
	return (multiline || out) && out.length <= max ? out : fail("INVALID_ARGS", `Invalid ${label} length`);
};
const normColor = (raw: unknown): string | undefined => {
	if (raw == null || raw === "") return undefined;
	const s = normStr(raw, 32, "color");
	return SAFE_COLOR_RE.test(s) ? s : fail("INVALID_ARGS", "Invalid color");
};
const normPriority = (raw: unknown): CalendarItemPriority | undefined =>
	raw == null
		? undefined
		: typeof raw === "string" && PRIORITIES.has(raw as CalendarItemPriority)
			? (raw as CalendarItemPriority)
			: fail("INVALID_ARGS", "Invalid priority");
const normProjectDir = (raw: unknown): string | undefined => {
	if (raw == null || raw === "") return undefined;
	const t = normStr(raw, 1024, "projectDir");
	return isAbsolute(t) && !t.split(/[\\/]/u).includes("..")
		? resolve(t)
		: fail("INVALID_ARGS", "projectDir must be an absolute path without '..'");
};

async function foldPath(raw: string): Promise<string> {
	let cur = resolve(raw);
	const tail: string[] = [];
	for (;;) {
		try {
			return foldProjectPath(resolve(await realpath(cur), ...tail));
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") return foldProjectPath(resolve(raw));
			const p = dirname(cur);
			if (p === cur) return foldProjectPath(resolve(raw));
			tail.unshift(cur.slice(p.length).replace(/^[\\/]+/u, ""));
			cur = p;
		}
	}
}
const lstatOrNull = (target: string) =>
	lstat(target).catch((e: NodeJS.ErrnoException) =>
		e.code === "ENOENT" ? null : fail("IO_ERROR", e.message),
	);
async function assertSafePath(agentDir: string, filePath: string): Promise<void> {
	const priv = resolve(droneDir(resolve(agentDir)));
	for (const dir of [resolve(agentDir), priv]) {
		const st = await lstatOrNull(dir);
		if (st && (st.isSymbolicLink() || !st.isDirectory())) fail("INVALID_PATH", "Unsafe calendar directory");
	}
	const leaf = await lstatOrNull(filePath);
	if (leaf && (leaf.isSymbolicLink() || !leaf.isFile())) fail("INVALID_PATH", "Unsafe calendar store file");
	if (!leaf) return;
	const [rp, rl] = await Promise.all([
		realpath(priv).catch(() => null),
		realpath(filePath).catch(() => null),
	]);
	if (rp && rl && relative(rp, rl) !== CALENDAR_FILE)
		fail("INVALID_PATH", "calendar-reminders.json escapes drone directory");
}

function buildItem(
	kind: unknown,
	input: Record<string, unknown>,
	now: number,
	prev?: CalendarItem,
	defSrc: CalendarItemSource = "user",
): CalendarItem {
	const notes = opt(input.notes, prev?.notes, (v) =>
		v == null ? undefined : normStr(v, MAX_CALENDAR_NOTES_LENGTH, "notes", true),
	);
	const projectDir = opt(input.projectDir, prev?.projectDir, normProjectDir);
	const common = {
		id: prev?.id ?? randomUUID(),
		title:
			prev && input.title === undefined
				? prev.title
				: normStr(input.title, MAX_CALENDAR_TITLE_LENGTH, "title"),
		...(notes !== undefined ? { notes } : {}),
		...(projectDir ? { projectDir } : {}),
		source: prev?.source ?? (input.source === "bot" || input.source === "user" ? input.source : defSrc),
		createdAt: prev?.createdAt ?? now,
		updatedAt: now,
	};
	if (kind === "event") {
		const ev = prev?.kind === "event" ? prev : undefined;
		const startAt = ev && input.startAt === undefined ? ev.startAt : asMs(input.startAt, "startAt");
		const endAt = ev && input.endAt === undefined ? ev.endAt : asMs(input.endAt, "endAt");
		if (endAt < startAt) fail("INVALID_ARGS", "endAt must be >= startAt");
		const allDay = input.allDay !== undefined ? asBool(input.allDay, "allDay") : ev?.allDay;
		const color = opt(input.color, ev?.color, normColor);
		return {
			...common,
			kind: "event",
			startAt,
			endAt,
			...(allDay !== undefined ? { allDay } : {}),
			...(color ? { color } : {}),
		};
	}
	if (kind === "reminder") {
		const r = prev?.kind === "reminder" ? prev : undefined;
		const dueAt = r && input.dueAt === undefined ? r.dueAt : asMs(input.dueAt, "dueAt");
		const completed =
			input.completed !== undefined ? asBool(input.completed, "completed") : (r?.completed ?? false);
		const priority = opt(input.priority, r?.priority, normPriority);
		return { ...common, kind: "reminder", dueAt, completed, ...(priority ? { priority } : {}) };
	}
	return fail("INVALID_ARGS", "kind must be 'event' or 'reminder'");
}

export class CalendarStore {
	private readonly filePath: string;
	private readonly json: JsonStore<CalendarState>;
	constructor(
		private readonly agentDir: string,
		private readonly now: () => number = Date.now,
	) {
		this.filePath = join(droneDir(agentDir), CALENDAR_FILE);
		this.json = new JsonStore<CalendarState>({
			path: this.filePath,
			storageId: "agent-calendar-reminders",
			defaultValue: emptyState,
			mode: 0o600,
			parse: parseState,
		});
	}
	private boundary() {
		const check = () => assertSafePath(this.agentDir, this.filePath);
		return {
			check,
			readBack: async <T>(value: T): Promise<T> => {
				await check();
				parseState(await readFile(this.filePath, "utf8"));
				return value;
			},
		};
	}
	async list(filter?: CalendarItemsFilter): Promise<CalendarItem[]> {
		await assertSafePath(this.agentDir, this.filePath);
		const state = await this.json.readStrict();
		const from = filter?.from !== undefined ? asMs(filter.from, "from") : undefined;
		const to = filter?.to !== undefined ? asMs(filter.to, "to") : undefined;
		const target = filter?.projectDir !== undefined ? normProjectDir(filter.projectDir) : undefined;
		const targetFold = target ? await foldPath(target) : undefined;
		const out: CalendarItem[] = [];
		for (const it of state.items) {
			if (filter?.includeCompleted === false && it.kind === "reminder" && it.completed) continue;
			if (it.kind === "event") {
				if ((to !== undefined && it.startAt > to) || (from !== undefined && it.endAt < from)) continue;
			} else if ((from !== undefined && it.dueAt < from) || (to !== undefined && it.dueAt > to)) continue;
			if (targetFold && (!it.projectDir || (await foldPath(it.projectDir)) !== targetFold)) continue;
			out.push(it);
		}
		const ts = (it: CalendarItem) => (it.kind === "event" ? it.startAt : it.dueAt);
		return out.sort((a, b) => ts(a) - ts(b) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
	}
	private async mutate<T extends CalendarItem>(
		fn: (items: CalendarItem[]) => { items: CalendarItem[]; result: T },
	): Promise<T> {
		let out: T | undefined;
		await this.json.updateChecked((s) => {
			const res = fn(s.items);
			out = res.result;
			return { v: 1, items: res.items };
		}, this.boundary());
		return out ?? fail("IO_ERROR", "Calendar store mutation failed");
	}
	create(raw: unknown, source: CalendarItemSource = "user"): Promise<CalendarItem> {
		const input = asObj(raw, "Calendar payload");
		return this.mutate((items) => {
			if (items.length >= MAX_CALENDAR_ITEMS)
				fail("LIMIT_EXCEEDED", `Calendar limit ${MAX_CALENDAR_ITEMS} reached`);
			const result = buildItem(input.kind, input, this.now(), undefined, source);
			return { items: [...items, result], result };
		});
	}
	update(rawId: unknown, rawPatch: unknown): Promise<CalendarItem> {
		const id = reqId(rawId);
		const patch = asObj(rawPatch, "Calendar patch");
		return this.mutate((items) => {
			const idx = items.findIndex((i) => i.id === id);
			const cur = idx >= 0 ? (items[idx] as CalendarItem) : fail("NOT_FOUND", `Not found: ${id}`);
			const result = buildItem(cur.kind, patch, this.now(), cur);
			return { items: items.map((x, i) => (i === idx ? result : x)), result };
		});
	}
	complete(rawId: unknown, completed = true): Promise<ReminderItem> {
		const id = reqId(rawId);
		asBool(completed, "completed");
		return this.mutate((items) => {
			const idx = items.findIndex((i) => i.id === id);
			const cur = idx >= 0 ? (items[idx] as CalendarItem) : fail("NOT_FOUND", `Not found: ${id}`);
			if (cur.kind !== "reminder") return fail("INVALID_ARGS", "Only reminders can be completed");
			const result: ReminderItem = { ...cur, completed, updatedAt: this.now() };
			return { items: items.map((x, i) => (i === idx ? result : x)), result };
		});
	}
	async delete(rawId: unknown): Promise<CalendarDeleteResult> {
		const id = reqId(rawId);
		let deleted = false;
		await this.json.updateChecked((s) => {
			const next = s.items.filter((i) => i.id !== id);
			deleted = next.length !== s.items.length;
			return deleted ? { v: 1, items: next } : s;
		}, this.boundary());
		return { deleted, id };
	}
}
