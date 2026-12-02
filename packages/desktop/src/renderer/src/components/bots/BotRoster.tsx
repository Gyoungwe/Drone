import type { BotRunRecord } from "@drone/shared";
import { type KeyboardEvent, useRef, useState } from "react";
import { type MessageKey, useT } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import { BotAvatar, resolveBotAvatar } from "./BotAvatar";
import { botSummary } from "./bot-format";
import { type BotStatus, botRing, botStatuses, statusText } from "./bot-status";

const GROUPS: ReadonlyArray<{ source: BotRow["bot"]["source"]; label: MessageKey }> = [
	{ source: "builtin", label: "bots.page.groupBuiltin" },
	{ source: "user", label: "bots.page.groupUser" },
	{ source: "project", label: "bots.page.groupProject" },
];

/** 状态前的符号：和外圈颜色配合，读屏读的是后面的文字。 */
const STATUS_MARK: Record<BotStatus["kind"], string> = {
	invalid: "⚠",
	conflict: "⚠",
	mainConflict: "⚠",
	draft: "✎",
	unapproved: "?",
	waiting: "●",
	working: "◌",
	lastFailed: "✕",
	main: "★",
	ready: "✓",
};

const STATUS_TONE: Record<BotStatus["kind"], string> = {
	invalid: "text-err",
	conflict: "text-err",
	mainConflict: "text-warn",
	draft: "text-ink-faint",
	unapproved: "text-warn",
	waiting: "text-warn",
	working: "text-accent",
	lastFailed: "text-err",
	main: "text-ink-faint",
	ready: "text-ink-faint",
};

function sourceLabel(row: BotRow): MessageKey {
	if (row.bot.overridesBuiltin) return "bots.source.overrides";
	return `bots.source.${row.bot.source}`;
}

function RosterOption({
	row,
	statuses,
	selected,
	focusable,
	onOpen,
	onFocus,
	onKeyDown,
	setRef,
}: {
	row: BotRow;
	statuses: BotStatus[];
	selected: boolean;
	focusable: boolean;
	onOpen: () => void;
	onFocus: () => void;
	onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
	setRef: (node: HTMLDivElement | null) => void;
}) {
	const t = useT();
	const { bot } = row;
	const description = botSummary(t, bot);
	return (
		<div
			ref={setRef}
			role="option"
			aria-selected={selected}
			tabIndex={focusable ? 0 : -1}
			className="bot-roster-row cursor-pointer"
			onClick={onOpen}
			onFocus={onFocus}
			onKeyDown={onKeyDown}
			data-bot={row.key}
		>
			<BotAvatar kind={resolveBotAvatar(bot.avatar, bot.name)} ring={botRing(statuses)} source={bot.source} />
			<span className="min-w-0 flex-1">
				<span className="flex items-center gap-2">
					<span className="truncate text-[13px] font-semibold text-ink">{bot.name}</span>
					<span className="shrink-0 rounded-full border border-border px-2 text-[10px] leading-4 text-ink-faint">
						{t(sourceLabel(row))}
					</span>
				</span>
				{description && (
					<span className="mt-0.5 block break-words text-[12px] leading-snug text-ink-dim">
						{description}
					</span>
				)}
				{statuses.map((status) => (
					<span
						key={status.kind}
						className={`mt-0.5 flex items-start gap-1 text-[11px] leading-snug ${STATUS_TONE[status.kind]}`}
					>
						<span aria-hidden="true">{STATUS_MARK[status.kind]}</span>
						<span className="min-w-0">{statusText(t, status)}</span>
					</span>
				))}
			</span>
		</div>
	);
}

/** 名册的键盘：焦点在行之间移动（roving tabindex），Enter / 空格打开。 */
function useRosterKeys(ordered: BotRow[], selectedKey: string | null, onOpen: (key: string) => void) {
	const [focusKey, setFocusKey] = useState<string | null>(null);
	const nodes = useRef(new Map<string, HTMLDivElement>());
	const current = ordered.find((row) => row.key === (focusKey ?? selectedKey)) ?? ordered[0];
	const move = (to: number) => {
		const target = ordered[Math.max(0, Math.min(ordered.length - 1, to))];
		if (!target) return;
		setFocusKey(target.key);
		nodes.current.get(target.key)?.focus();
	};
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const index = current ? ordered.indexOf(current) : -1;
		const actions: Record<string, () => void> = {
			ArrowDown: () => move(index + 1),
			ArrowUp: () => move(index - 1),
			Home: () => move(0),
			End: () => move(ordered.length - 1),
			Enter: () => current && onOpen(current.key),
			" ": () => current && onOpen(current.key),
		};
		const action = actions[event.key];
		if (!action) return;
		event.preventDefault();
		action();
	};
	const setRef = (key: string) => (node: HTMLDivElement | null) => {
		if (node) nodes.current.set(key, node);
		else nodes.current.delete(key);
	};
	return { currentKey: current?.key, setFocusKey, onKeyDown, setRef };
}

/**
 * 名册：listbox。Tab 进入（落在当前选中或第一行），上下方向键在 bot 之间移动，Home / End 到两头，
 * Enter 或空格打开。按来源分组（自带 / 我建的 / 项目里带的）。
 */
export function BotRoster({
	rows,
	waiting,
	lastRuns,
	selectedKey,
	onOpen,
}: {
	rows: BotRow[];
	waiting: Record<string, number>;
	lastRuns: Record<string, BotRunRecord | null>;
	selectedKey: string | null;
	onOpen: (key: string) => void;
}) {
	const t = useT();
	const ordered = GROUPS.flatMap((group) => rows.filter((row) => row.bot.source === group.source));
	const keys = useRosterKeys(ordered, selectedKey, onOpen);
	return (
		<div role="listbox" aria-label={t("bots.page.rosterLabel")} className="space-y-3">
			{GROUPS.map((group) => {
				const members = ordered.filter((row) => row.bot.source === group.source);
				if (members.length === 0) return null;
				return (
					<fieldset key={group.source} className="m-0 border-0 p-0">
						<legend className="px-2 pb-1 text-[11px] font-medium text-ink-faint">{t(group.label)}</legend>
						{members.map((row) => (
							<RosterOption
								key={row.key}
								row={row}
								statuses={botStatuses(row, waiting[row.key] ?? 0, lastRuns[row.key])}
								selected={row.key === selectedKey}
								focusable={row.key === keys.currentKey}
								onOpen={() => onOpen(row.key)}
								onFocus={() => keys.setFocusKey(row.key)}
								onKeyDown={keys.onKeyDown}
								setRef={keys.setRef(row.key)}
							/>
						))}
					</fieldset>
				);
			})}
		</div>
	);
}
