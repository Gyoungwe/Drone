import { useI18nStore, useT } from "../../i18n";
import { BOT_TOOL_GROUPS, botToolOptions } from "./bot-tools";

/**
 * 「可用的方法与资源」：按用途分组勾选，显示中文名；内部名称只在悬停提示里（方便排错）。
 * 表外的插件工具归「未分组」，显示「不在 Drone 自带清单里的方法」（可能是插件的，也可能写错了），内部名称作次要文字。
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
	const toggle = (name: string, on: boolean) =>
		onChange(on ? [...value, name] : value.filter((item) => item !== name));
	return (
		<div>
			<p className="mb-1 text-[11px] text-ink-faint">{t("bots.tools.hint")}</p>
			<div className="grid gap-2 sm:grid-cols-2">
				{BOT_TOOL_GROUPS.map((group) => {
					const members = options.filter((option) => option.group === group);
					if (members.length === 0) return null;
					return (
						<fieldset key={group} className="rounded-lg border border-border px-2 py-2">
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
										className="mt-0.5"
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
					);
				})}
			</div>
		</div>
	);
}
