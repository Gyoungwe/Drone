import type { BotDetail, SkillRepositoryAddInput } from "@drone/shared";
import { useMemo, useState } from "react";
import { getPi } from "../../api";
import {
	BOT_TOOL_GROUPS,
	type BotToolGroup,
	type BotToolOption,
	botToolOptions,
} from "../../components/bots/bot-tools";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { AddSkillRepoDialog } from "../../components/workbench/AddSkillRepoDialog";
import { useI18nStore, useT } from "../../i18n";
import { restartForResearchSkillsWithGuard } from "../../lib/restart-research-skills";
import { pushToast } from "../../stores/toasts";
import { GroupLabel } from "../settings/parts";
import type { BotPatch } from "./bot-actions";

type Filter = BotToolGroup | "all";

function useToolOptions(tools: readonly string[]) {
	const language = useI18nStore((s) => s.language);
	return useMemo(() => botToolOptions(tools, language), [tools, language]);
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
	const groups: Filter[] = ["all", ...BOT_TOOL_GROUPS.filter((g) => (counts.get(g) ?? 0) > 0)];
	return (
		<div className="v2-bot-chips">
			{groups.map((g) => (
				<button key={g} type="button" className={g === value ? "is-active" : ""} onClick={() => onChange(g)}>
					{g === "all" ? t("bots.v2.all") : t(`bots.tools.group.${g}`)}{" "}
					<span className="tabular-nums">{counts.get(g) ?? 0}</span>
				</button>
			))}
		</div>
	);
}

function ToolLine({ option, action }: { option: BotToolOption; action?: React.ReactNode }) {
	const t = useT();
	return (
		<div className="v2-bot-cap">
			<div className="min-w-0 flex-1">
				<div className="v2-bot-cap-name">
					{option.label ?? t("bots.v2.notInHost")}
					<span className="v2-bot-tag">{t(`bots.tools.group.${option.group}`)}</span>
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
	const shown = options.filter((o) => !q || o.name.includes(q) || (o.label ?? "").toLowerCase().includes(q));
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

const EMPTY_REPO: SkillRepositoryAddInput = { kind: "git", source: "", license: "" };

/** 「从 URL 安装技能」= 宿主的「添加技能源」（同一个弹窗模板、同一条校验与重启守卫） */
function useSkillUrlInstall() {
	const t = useT();
	const [draft, setDraft] = useState<SkillRepositoryAddInput | null>(null);
	const [busy, setBusy] = useState(false);
	const submit = async () => {
		if (!draft) return;
		if (!draft.source.trim() || !draft.license.trim()) {
			pushToast("warning", "skillsConnections.repositoryRequired");
			return;
		}
		setBusy(true);
		try {
			await getPi().addSkillRepository({
				...draft,
				source: draft.source.trim(),
				license: draft.license.trim(),
			});
			setDraft(null);
			pushToast("info", "bots.v2.urlDone", draft.source.trim());
			await restartForResearchSkillsWithGuard();
		} catch (error) {
			pushToast("error", "bots.v2.failed", String((error as Error)?.message ?? error));
		} finally {
			setBusy(false);
		}
	};
	return { draft, busy, open: () => setDraft(EMPTY_REPO), close: () => setDraft(null), setDraft, submit, t };
}

/** 能力挂载：已挂载的方法按用途筛选、逐项移除；从宿主选择；从 URL 安装技能（宿主技能源）。 */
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
	const skill = useSkillUrlInstall();
	const counts = new Map<Filter, number>([["all", mounted.length]]);
	for (const o of mounted) counts.set(o.group, (counts.get(o.group) ?? 0) + 1);
	const shown = filter === "all" ? mounted : mounted.filter((o) => o.group === filter);
	return (
		<>
			<GroupLabel>{t("bots.v2.groupCaps")}</GroupLabel>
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
					<button type="button" className="v2-bot-btn" onClick={skill.open}>
						{t("bots.v2.fromUrl")}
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
			{skill.draft && (
				<AddSkillRepoDialog
					draft={skill.draft}
					busy={skill.busy}
					onChange={skill.setDraft}
					onClose={skill.close}
					onSubmit={() => void skill.submit()}
				/>
			)}
		</>
	);
}
