import type { BotDetail } from "@drone/shared";
import { useMemo, useState } from "react";
import { ChevronRightIcon } from "../../components/icons";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useI18nStore, useT } from "../../i18n";
import { GroupLabel } from "../settings/parts";
import type { BotPatch } from "./bot-actions";
import {
	V2_BOT_TOOL_GROUPS,
	type V2BotToolGroup,
	type V2BotToolOption,
	v2BotToolOptions,
	v2ToolGroupLabel,
} from "./bot-tool-catalog";

type Filter = V2BotToolGroup | "all";

function useToolOptions(tools: readonly string[]) {
	const language = useI18nStore((s) => s.language);
	return useMemo(() => v2BotToolOptions(tools, language), [tools, language]);
}

function FilterChips({
	value,
	onChange,
	counts,
}: {
	value: Filter;
	onChange: (f: Filter) => void;
	counts: Map<Filter, number>;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const groups: Filter[] = ["all", ...V2_BOT_TOOL_GROUPS.filter((g) => (counts.get(g) ?? 0) > 0)];
	return (
		<div className="v2-bot-chips">
			{groups.map((g) => (
				<button key={g} type="button" className={g === value ? "is-active" : ""} onClick={() => onChange(g)}>
					{g === "all" ? t("bots.v2.all") : v2ToolGroupLabel(g, language)}{" "}
					<span className="tabular-nums">{counts.get(g) ?? 0}</span>
				</button>
			))}
		</div>
	);
}

function ToolLine({ option, action }: { option: V2BotToolOption; action?: React.ReactNode }) {
	const language = useI18nStore((s) => s.language);
	return (
		<div className="v2-bot-cap">
			<div className="min-w-0 flex-1">
				<div className="v2-bot-cap-name">
					{option.label}
					<span className="v2-bot-tag">{v2ToolGroupLabel(option.group, language)}</span>
				</div>
				<div className="v2-bot-cap-id">{option.name}</div>
			</div>
			{action}
		</div>
	);
}

function HostPicker({
	detail,
	onClose,
	onApply,
}: {
	detail: BotDetail;
	onClose: () => void;
	onApply: (tools: string[]) => void;
}) {
	const t = useT();
	const options = useToolOptions(detail.tools);
	const [picked, setPicked] = useState(() => new Set(detail.tools));
	const [query, setQuery] = useState("");
	const q = query.trim().toLowerCase();
	const shown = options.filter(
		(o) => !q || o.name.toLowerCase().includes(q) || (o.label ?? "").toLowerCase().includes(q),
	);
	const toggle = (name: string) =>
		setPicked((prev) => {
			const next = new Set(prev);
			if (next.has(name)) next.delete(name);
			else next.add(name);
			return next;
		});
	return (
		<EditorialModal
			open
			size="lg"
			title={t("bots.v2.pickTitle")}
			subtitle={t("bots.v2.pickSubtitle", { name: detail.name })}
			onClose={onClose}
			footerHint={t("bots.v2.pickCount", { count: picked.size })}
			actions={[
				{ label: t("common.cancel"), variant: "secondary", onClick: onClose },
				{ label: t("bots.v2.pickApply"), variant: "primary", onClick: () => onApply([...picked]) },
			]}
		>
			<input
				className="v2-bot-input is-search"
				placeholder={t("bots.v2.pickSearch")}
				value={query}
				onChange={(e) => setQuery(e.target.value)}
			/>
			<div className="v2-bot-pick-list">
				{shown.length === 0 && <p className="v2-bot-note">{t("bots.v2.pickEmpty")}</p>}
				{shown.map((o) => (
					<label key={o.name} className="v2-bot-pick">
						<input type="checkbox" checked={picked.has(o.name)} onChange={() => toggle(o.name)} />
						<ToolLine option={o} />
					</label>
				))}
			</div>
		</EditorialModal>
	);
}

/**
 * 内置工具：Bot 自己定义的工具清单，平时折叠成页底一行淡字；展开后按用途筛选、逐项移除、从宿主选择。
 * 技能 / 连接 / 插件的安装与分配在「技能与连接」页。
 */
export function CapabilitySection({
	detail,
	readOnly,
	save,
}: {
	detail: BotDetail;
	readOnly: boolean;
	save: (p: BotPatch) => void;
}) {
	const t = useT();
	const options = useToolOptions(detail.tools);
	const mounted = options.filter((o) => detail.tools.includes(o.name));
	const [filter, setFilter] = useState<Filter>("all");
	const [picking, setPicking] = useState(false);
	const [open, setOpen] = useState(false);
	const counts = new Map<Filter, number>([["all", mounted.length]]);
	for (const o of mounted) counts.set(o.group, (counts.get(o.group) ?? 0) + 1);
	const shown = filter === "all" ? mounted : mounted.filter((o) => o.group === filter);
	if (!open)
		return (
			<button type="button" className="v2-bot-fold" aria-expanded={false} onClick={() => setOpen(true)}>
				<ChevronRightIcon size={12} aria-hidden />
				{t("bots.v2.toolsFold")}
			</button>
		);
	return (
		<>
			<GroupLabel>
				<button type="button" className="v2-bot-fold is-open" aria-expanded onClick={() => setOpen(false)}>
					<ChevronRightIcon size={12} aria-hidden />
					{t("bots.v2.groupCaps")}
				</button>
			</GroupLabel>
			<div className="v2-bot-caps-bar">
				<FilterChips value={filter} onChange={setFilter} counts={counts} />
				<span className="v2-bot-caps-actions">
					<button
						type="button"
						className="v2-bot-btn is-primary"
						disabled={readOnly}
						onClick={() => setPicking(true)}
					>
						{t("bots.v2.pickHost")}
					</button>
				</span>
			</div>
			{shown.length === 0 ? (
				<p className="v2-bot-empty-box">
					{mounted.length ? t("bots.v2.capsFilterEmpty") : t("bots.v2.capsEmpty", { name: detail.name })}
				</p>
			) : (
				<div className="v2-bot-cap-list">
					{shown.map((o) => (
						<ToolLine
							key={o.name}
							option={o}
							action={
								!readOnly && (
									<button
										type="button"
										className="v2-bot-remove"
										title={t("bots.v2.removeHint")}
										onClick={() => save({ tools: detail.tools.filter((n) => n !== o.name) })}
									>
										{t("bots.v2.remove")}
									</button>
								)
							}
						/>
					))}
				</div>
			)}
			{picking && (
				<HostPicker
					detail={detail}
					onClose={() => setPicking(false)}
					onApply={(tools) => {
						setPicking(false);
						save({ tools });
					}}
				/>
			)}
		</>
	);
}
