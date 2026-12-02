import { useI18nStore, useT } from "../../i18n";
import { Switch } from "../ui/Switch";
import { BOT_TOOL_GROUPS, type BotToolGroup, type BotToolOption, botToolOptions } from "./bot-tools";

function CapabilityGroupCard({
	group,
	members,
	value,
	readOnly,
	onToggleGroup,
}: {
	group: BotToolGroup;
	members: BotToolOption[];
	value: readonly string[];
	readOnly: boolean;
	onToggleGroup: (members: BotToolOption[], enable: boolean) => void;
}) {
	const t = useT();
	const selectedCount = members.filter((option) => value.includes(option.name)).length;
	const allOn = selectedCount === members.length && members.length > 0;
	const someOn = selectedCount > 0 && selectedCount < members.length;

	return (
		<div
			className={`flex items-start justify-between gap-3 rounded-xl border px-3 py-3 transition-colors ${
				selectedCount > 0 ? "border-border-strong bg-surface" : "border-border bg-canvas/50"
			}`}
		>
			<div className="min-w-0 flex-1">
				<div className="flex items-center gap-2">
					<span className="truncate text-[12px] font-medium text-ink">{t(`bots.tools.group.${group}`)}</span>
					<span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-[10px] tabular-nums text-ink-dim">
						{selectedCount}/{members.length}
					</span>
				</div>
				<p className="mt-1 text-[11px] leading-relaxed text-ink-dim">{t(`bots.tools.groupHint.${group}`)}</p>
			</div>
			<Switch
				checked={allOn || someOn}
				indeterminate={someOn}
				disabled={readOnly}
				aria-label={t(`bots.tools.group.${group}`)}
				onCheckedChange={(checked) => onToggleGroup(members, checked)}
			/>
		</div>
	);
}

/**
 * 「可用的方法与资源」（#12 简化重写）：
 * 顶层展示按领域分组的一键能力卡片开关，降低配置复杂度；
 * 需要微调单个底层工具时，展开下方高级明细清单（保留每项悬停内部名）。
 */
export function BotToolPicker({
	value,
	onChange,
	readOnly,
}: {
	value: readonly string[];
	onChange: (tools: string[]) => void;
	readOnly: boolean;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const options = botToolOptions(value, language);
	const grouped = BOT_TOOL_GROUPS.map((group) => ({
		group,
		members: options.filter((option) => option.group === group),
	})).filter((entry) => entry.members.length > 0);

	const toggle = (name: string, on: boolean) =>
		onChange(on ? [...new Set([...value, name])] : value.filter((item) => item !== name));

	const toggleGroup = (members: BotToolOption[], enable: boolean) => {
		const next = new Set(value);
		for (const option of members) {
			if (enable) next.add(option.name);
			else next.delete(option.name);
		}
		onChange([...next]);
	};

	return (
		<div data-testid="bot-tool-picker">
			<div className="mb-2 flex flex-wrap items-center justify-between gap-2">
				<p className="text-[11px] text-ink-faint">{t("bots.tools.hint")}</p>
				<span className="rounded-full bg-hover px-2 py-0.5 text-[11px] tabular-nums text-ink-dim">
					{t("bots.tools.selectedCount", { selected: value.length, total: options.length })}
				</span>
			</div>
			<div className="grid gap-2 sm:grid-cols-2">
				{grouped.map(({ group, members }) => (
					<CapabilityGroupCard
						key={group}
						group={group}
						members={members}
						value={value}
						readOnly={readOnly}
						onToggleGroup={toggleGroup}
					/>
				))}
			</div>
			<details className="mt-3 rounded-xl border border-border bg-canvas/40 px-3 py-2">
				<summary className="cursor-pointer select-none text-[12px] font-medium text-ink-2 hover:text-ink">
					{t("bots.tools.customize")}
				</summary>
				<div className="mt-3 grid gap-2 sm:grid-cols-2">
					{grouped.map(({ group, members }) => (
						<fieldset key={group} className="rounded-lg border border-border bg-surface px-3 py-2">
							<legend className="px-1 text-[11px] font-medium text-ink-dim">
								{t(`bots.tools.group.${group}`)}
							</legend>
							{members.map((option) => (
								<label
									key={option.name}
									className="flex items-start gap-2 py-0.5 text-[12px] text-ink-2"
									title={option.name}
								>
									<input
										type="checkbox"
										className="mt-1"
										checked={value.includes(option.name)}
										disabled={readOnly}
										onChange={(event) => toggle(option.name, event.target.checked)}
									/>
									<span className="min-w-0">
										{option.label ?? t("bots.tools.unlistedTool")}
										{option.label === null && (
											<span className="ml-1 font-mono text-[10px] text-ink-faint">{option.name}</span>
										)}
									</span>
								</label>
							))}
						</fieldset>
					))}
				</div>
			</details>
		</div>
	);
}
