import { create } from "zustand";
import { type DayChip, dayStart } from "./schedule-model";

export type PlanRepeat = "once" | "daily" | "weekly";

export interface ManualSchedulePlan {
	id: string;
	title: string;
	/** YYYY-MM-DD */
	date: string;
	/** HH:mm */
	startTime: string;
	/** HH:mm */
	endTime?: string;
	repeat: PlanRepeat;
	note: string;
	tag: string;
	done: boolean;
	createdAt: number;
}

export type NewManualPlanInput = Omit<ManualSchedulePlan, "id" | "done" | "createdAt">;

const PLANS_KEY = "drone.v2.manualSchedulePlans.v1";
const END_TIMES_KEY = "drone.v2.scheduleEndTimes.v1";

function isValidPlan(item: unknown): item is ManualSchedulePlan {
	if (!item || typeof item !== "object" || Array.isArray(item)) return false;
	const p = item as Partial<ManualSchedulePlan>;
	return (
		typeof p.id === "string" &&
		p.id.length > 0 &&
		typeof p.title === "string" &&
		typeof p.date === "string" &&
		typeof p.startTime === "string" &&
		(p.repeat === "once" || p.repeat === "daily" || p.repeat === "weekly") &&
		typeof p.note === "string" &&
		typeof p.tag === "string" &&
		typeof p.done === "boolean" &&
		typeof p.createdAt === "number"
	);
}

function readStoredPlans(): ManualSchedulePlan[] {
	try {
		const raw = globalThis.localStorage?.getItem(PLANS_KEY);
		if (!raw) return [];
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.filter(isValidPlan) : [];
	} catch {
		return [];
	}
}

function readStoredEndTimes(): Record<string, string> {
	try {
		const raw = globalThis.localStorage?.getItem(END_TIMES_KEY);
		if (!raw) return {};
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
			if (typeof v === "string") out[k] = v;
		}
		return out;
	} catch {
		return {};
	}
}

function writeJson(key: string, value: unknown): void {
	try {
		globalThis.localStorage?.setItem(key, JSON.stringify(value));
	} catch {
		// localStorage 不可用时静默降级
	}
}

export function toDateKey(dayMs: number): string {
	const d = new Date(dayMs);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, "0");
	const day = String(d.getDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

export function isValidDateKey(dateKey: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/u.test(dateKey)) return false;
	const [y, m, d] = dateKey.split("-").map(Number);
	if (!y || !m || !d) return false;
	const parsed = new Date(y, m - 1, d);
	return parsed.getFullYear() === y && parsed.getMonth() === m - 1 && parsed.getDate() === d;
}

export function parseDateKey(dateKey: string): number {
	if (!isValidDateKey(dateKey)) return dayStart(Date.now());
	const [y, m, d] = dateKey.split("-").map(Number);
	return new Date(y as number, (m as number) - 1, d as number).getTime();
}

export function parseTimeMinutes(hhmm: string): number {
	const [h = 0, m = 0] = hhmm.split(":").map(Number);
	const hh = Number.isFinite(h) ? Math.max(0, Math.min(23, h)) : 0;
	const mm = Number.isFinite(m) ? Math.max(0, Math.min(59, m)) : 0;
	return hh * 60 + mm;
}

export function addMinutesToTime(hhmm: string, deltaMinutes: number): string {
	const total = Math.max(0, Math.min(23 * 60 + 59, parseTimeMinutes(hhmm) + deltaMinutes));
	const hh = String(Math.floor(total / 60)).padStart(2, "0");
	const mm = String(total % 60).padStart(2, "0");
	return `${hh}:${mm}`;
}

export function botEndTimeKey(botId: string, routineName: string): string {
	return `${botId}:${routineName.trim()}`;
}

/** 计算包含 anchorDayMs 的周一至周日 7 天 0 点时间戳。 */
export function weekDaysAround(anchorDayMs: number): number[] {
	const d = new Date(dayStart(anchorDayMs));
	const offset = (d.getDay() + 6) % 7;
	const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - offset);
	return Array.from({ length: 7 }, (_, i) =>
		new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i).getTime(),
	);
}

/** 判断某条手动计划是否落在目标日期 dayMs 上。 */
export function planOccursOnDay(plan: ManualSchedulePlan, dayMs: number): boolean {
	const target = dayStart(dayMs);
	const origin = parseDateKey(plan.date);
	if (plan.repeat === "once") return target === origin;
	if (target < origin) return false;
	if (plan.repeat === "daily") return true;
	return new Date(target).getDay() === new Date(origin).getDay();
}

/** 将某天上的手动计划转换为 DayChip 并与 Bot 日程芯片合并，严格按开始时间升序排列。 */
export function mergeCalendarChips(
	baseChips: ReadonlyMap<number, DayChip[]>,
	days: readonly number[],
	plans: readonly ManualSchedulePlan[],
	endTimes: Readonly<Record<string, string>>,
	query: string,
): Map<number, DayChip[]> {
	const q = query.trim().toLowerCase();
	const filteredPlans = q
		? plans.filter(
				(p) =>
					p.title.toLowerCase().includes(q) ||
					p.note.toLowerCase().includes(q) ||
					p.tag.toLowerCase().includes(q),
			)
		: plans;

	const merged = new Map<number, DayChip[]>();
	for (const day of days) {
		const dayKey = dayStart(day);
		const existing = (baseChips.get(dayKey) ?? []).map((chip) => {
			const endTime =
				chip.endTime ??
				(chip.routineName ? endTimes[botEndTimeKey(chip.botId, chip.routineName)] : undefined);
			return { ...chip, kind: chip.kind ?? ("bot" as const), ...(endTime ? { endTime } : {}) };
		});
		const manual: DayChip[] = [];
		for (const plan of filteredPlans) {
			if (!planOccursOnDay(plan, dayKey)) continue;
			const mins = parseTimeMinutes(plan.startTime);
			const d = new Date(dayKey);
			const at = new Date(
				d.getFullYear(),
				d.getMonth(),
				d.getDate(),
				Math.floor(mins / 60),
				mins % 60,
			).getTime();
			manual.push({
				id: `m:${plan.id}@${dayKey}`,
				at,
				endTime: plan.endTime,
				botId: "__manual__",
				botName: plan.title,
				title: plan.title,
				tone: plan.done ? "ok" : "manual",
				kind: "manual",
				done: plan.done,
				planId: plan.id,
			});
		}
		const all = [...existing, ...manual].sort((a, b) => a.at - b.at);
		if (all.length > 0) merged.set(dayKey, all);
	}
	return merged;
}

interface ManualPlansState {
	plans: ManualSchedulePlan[];
	endTimes: Record<string, string>;
	addPlan: (input: NewManualPlanInput) => ManualSchedulePlan;
	updatePlan: (id: string, patch: Partial<Omit<ManualSchedulePlan, "id" | "createdAt">>) => void;
	toggleDone: (id: string) => void;
	removePlan: (id: string) => void;
	setBotEndTime: (botId: string, routineName: string, endTime: string | undefined) => void;
	resetFromStorage: () => void;
}

export const useManualPlansStore = create<ManualPlansState>((set, get) => ({
	plans: readStoredPlans(),
	endTimes: readStoredEndTimes(),
	addPlan: (input) => {
		const created: ManualSchedulePlan = {
			...input,
			id: `plan-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
			done: false,
			createdAt: Date.now(),
		};
		const next = [...get().plans, created];
		writeJson(PLANS_KEY, next);
		set({ plans: next });
		return created;
	},
	updatePlan: (id, patch) => {
		const next = get().plans.map((p) => (p.id === id ? { ...p, ...patch } : p));
		writeJson(PLANS_KEY, next);
		set({ plans: next });
	},
	toggleDone: (id) => {
		const next = get().plans.map((p) => (p.id === id ? { ...p, done: !p.done } : p));
		writeJson(PLANS_KEY, next);
		set({ plans: next });
	},
	removePlan: (id) => {
		const next = get().plans.filter((p) => p.id !== id);
		writeJson(PLANS_KEY, next);
		set({ plans: next });
	},
	setBotEndTime: (botId, routineName, endTime) => {
		const key = botEndTimeKey(botId, routineName);
		const next = { ...get().endTimes };
		if (endTime) next[key] = endTime;
		else delete next[key];
		writeJson(END_TIMES_KEY, next);
		set({ endTimes: next });
	},
	resetFromStorage: () => {
		set({
			plans: readStoredPlans(),
			endTimes: readStoredEndTimes(),
		});
	},
}));
