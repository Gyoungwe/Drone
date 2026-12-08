import { type SlashCommandInfo, skillDisplayName } from "@drone/shared";
import { useEffect, useRef } from "react";
import { useI18nStore, useT } from "../../i18n";
import { groupCommands, isSpecializedCommand } from "./slash-filter";

const BUILTIN_DESC_KEYS = {
	compact: "composer.slashBuiltin.compact",
	name: "composer.slashBuiltin.name",
	export: "composer.slashBuiltin.export",
	settings: "composer.slashBuiltin.settings",
} as const;

type BuiltinCommandName = keyof typeof BUILTIN_DESC_KEYS;

function resolveCommandDescription(command: SlashCommandInfo, t: ReturnType<typeof useT>): string {
	if (!command.supported) return t("workflows.unavailable");
	if (command.source === "builtin" && command.name in BUILTIN_DESC_KEYS) {
		return t(BUILTIN_DESC_KEYS[command.name as BuiltinCommandName]);
	}
	return command.description;
}

/** 斜杠命令补全面板：纯展示，分组（内置/模板/skill/扩展），受控选中与回调由 Composer 驱动 */
export function SlashMenu({
	commands,
	query,
	selectedIndex,
	onSelectedIndexChange,
	onPick,
	showSpecialized = false,
	onToggleSpecialized,
}: {
	commands: SlashCommandInfo[];
	query: string;
	/** 当前选中项在过滤后列表中的下标 */
	selectedIndex: number;
	onSelectedIndexChange: (index: number) => void;
	onPick: (command: SlashCommandInfo) => void;
	showSpecialized?: boolean;
	onToggleSpecialized?: () => void;
}) {
	const t = useT();
	const listRef = useRef<HTMLDivElement>(null);
	const language = useI18nStore((s) => s.language);
	const groups = groupCommands(commands, query, showSpecialized);
	const flat = groups.flatMap((group) => group.items);
	const indexes = new Map(flat.map((command, index) => [command, index]));
	const specializedCount = commands.filter(isSpecializedCommand).length;
	const active = Math.max(0, Math.min(selectedIndex, Math.max(flat.length - 1, 0)));

	// 选中项超出可视区域时跟随滚动（键盘上下移动/鼠标悬停均生效）
	useEffect(() => {
		const container = listRef.current;
		if (!container) return;
		const item = container.querySelector<HTMLElement>(`[data-index="${active}"]`);
		if (!item) return;
		const cRect = container.getBoundingClientRect();
		const iRect = item.getBoundingClientRect();
		if (iRect.top < cRect.top) {
			container.scrollTop -= cRect.top - iRect.top;
		} else if (iRect.bottom > cRect.bottom) {
			container.scrollTop += iRect.bottom - cRect.bottom;
		}
	}, [active]);

	if (flat.length === 0 && (query || !specializedCount)) {
		return (
			<div className="mb-2 rounded-lg border border-border bg-surface py-2 text-center text-xs text-ink-faint shadow-pop">
				{t("slash.noMatch")}
			</div>
		);
	}

	return (
		<div
			ref={listRef}
			className="mb-2 max-h-64 overflow-y-auto rounded-lg border border-border bg-surface shadow-pop"
		>
			{groups.map((group) => (
				<div key={group.source} data-command-group={group.source}>
					<p className="px-3 pt-2 pb-1 text-[11px] font-medium text-ink-faint">
						{t(`slash.group.${group.source}`)}
					</p>
					{group.items.map((command) => {
						const index = indexes.get(command) ?? 0;
						const unsupported = !command.supported;
						const specialized = isSpecializedCommand(command);
						return (
							<button
								key={`${command.source}:${command.name}`}
								type="button"
								data-index={index}
								data-command={command.name}
								disabled={unsupported}
								onMouseDown={(event) => event.preventDefault()}
								className={`flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] transition-colors ${
									index === active ? "bg-hover text-ink" : "text-ink-2 hover:bg-hover"
								} ${unsupported ? "cursor-not-allowed opacity-50" : ""}`}
								onMouseEnter={() => onSelectedIndexChange(index)}
								onClick={() => onPick(command)}
							>
								<span className="min-w-0 max-w-[65%] shrink-0">
									<span className="block truncate font-mono text-ink-dim">
										{specialized ? skillDisplayName(command.name, language) : `/${command.name}`}
									</span>
									{!unsupported && specialized && (
										<span className="block truncate font-mono text-[11px] text-ink-faint">
											/{command.name}
										</span>
									)}
									{command.aliases?.length ? (
										<span className="block truncate text-[11px] text-ink-faint">
											{t("skillsCatalog.aliases")} {command.aliases.map((alias) => `/${alias}`).join(" · ")}
										</span>
									) : null}
								</span>
								<span className="min-w-0 flex-1 truncate text-ink-faint">
									{resolveCommandDescription(command, t)}
								</span>
								{command.argumentHint && (
									<span className="shrink-0 font-mono text-[11px] text-border-strong">
										{command.argumentHint}
									</span>
								)}
							</button>
						);
					})}
				</div>
			))}
			{!query && specializedCount > 0 && onToggleSpecialized && (
				<button
					type="button"
					className="sticky bottom-0 z-10 w-full border-t border-border bg-surface px-3 py-2 text-left text-xs text-ink-dim hover:bg-hover"
					aria-expanded={showSpecialized}
					onMouseDown={(event) => event.preventDefault()}
					onClick={onToggleSpecialized}
				>
					{t(showSpecialized ? "workflows.compact" : "workflows.advanced", {
						count: specializedCount,
					})}
				</button>
			)}
		</div>
	);
}
