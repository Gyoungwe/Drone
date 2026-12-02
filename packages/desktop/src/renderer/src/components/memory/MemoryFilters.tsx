import type { BotSummary, MemoryEntryView } from "@drone/shared";
import { useId } from "react";
import { useT } from "../../i18n";
import { cleanBotText } from "../bots/BotText";
import { inputClass, labelClass } from "../bots/form-style";
import {
	type AuthorFilter,
	authorFilterOf,
	type ClaimFilter,
	type LayerFilter,
	type MemoryFilters,
} from "./memory-format";

function Select<T extends string>({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: T;
	options: ReadonlyArray<{ value: T; label: string }>;
	onChange: (value: T) => void;
}) {
	const id = useId();
	return (
		<div className="min-w-[9rem]">
			<label className={labelClass} htmlFor={id}>
				{label}
			</label>
			<select
				id={id}
				className={inputClass}
				value={value}
				onChange={(event) =>
					onChange(options.find((option) => option.value === event.target.value)?.value ?? value)
				}
			>
				{options.map((option) => (
					<option key={option.value} value={option.value}>
						{option.label}
					</option>
				))}
			</select>
		</div>
	);
}

/** 作者筛选的选项：你、系统、早期记录，加上条目里出现过的每个 bot（用名册里的名字）。 */
function useAuthorOptions(entries: readonly MemoryEntryView[], bots: readonly BotSummary[]) {
	const t = useT();
	const botIds = [...new Set(entries.filter((e) => e.authorKind === "bot").map((e) => authorFilterOf(e)))];
	const options: Array<{ value: AuthorFilter; label: string }> = [
		{ value: "all", label: t("memoryPage.filter.all") },
		{ value: "user", label: t("memoryPage.author.user") },
		{ value: "system", label: t("memoryPage.author.system") },
		{ value: "legacy", label: t("memoryPage.author.legacy") },
	];
	for (const value of botIds) {
		const id = value.slice(4);
		options.push({ value, label: cleanBotText(bots.find((bot) => bot.id === id)?.name ?? id, true) });
	}
	return options;
}

/** 按层、按作者、按类型筛选，三者可组合。 */
export function MemoryFilterBar({
	filters,
	entries,
	bots,
	projectAvailable,
	onChange,
}: {
	filters: MemoryFilters;
	entries: readonly MemoryEntryView[];
	bots: readonly BotSummary[];
	projectAvailable: boolean;
	onChange: (next: MemoryFilters) => void;
}) {
	const t = useT();
	const authors = useAuthorOptions(entries, bots);
	const layers: Array<{ value: LayerFilter; label: string }> = [
		{ value: "all", label: t("memoryPage.filter.all") },
		{ value: "global", label: t("memoryPage.layer.global") },
		...(projectAvailable ? [{ value: "project" as const, label: t("memoryPage.layer.projectShort") }] : []),
	];
	const claims: Array<{ value: ClaimFilter; label: string }> = [
		{ value: "all", label: t("memoryPage.filter.all") },
		{ value: "fact", label: t("memoryPage.claim.fact") },
		{ value: "judgment", label: t("memoryPage.claim.judgment") },
		{ value: "unset", label: t("memoryPage.claim.unset") },
	];
	return (
		<fieldset
			className="flex flex-wrap gap-3 rounded-2xl border border-border bg-surface p-4 shadow-soft"
			aria-label={t("memoryPage.filter.label")}
		>
			<Select
				label={t("memoryPage.filter.layer")}
				value={filters.layer}
				options={layers}
				onChange={(layer) => onChange({ ...filters, layer })}
			/>
			<Select
				label={t("memoryPage.filter.author")}
				value={filters.author}
				options={authors}
				onChange={(author) => onChange({ ...filters, author })}
			/>
			<Select
				label={t("memoryPage.filter.claim")}
				value={filters.claim}
				options={claims}
				onChange={(claim) => onChange({ ...filters, claim })}
			/>
		</fieldset>
	);
}
