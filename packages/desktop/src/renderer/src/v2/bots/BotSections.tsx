import type { BotDetail, BotMemoryMode, BotPermission } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { InlineBanner, MetaTag } from "../primitives";
import { GroupLabel, Rows, Segmented, Select, SettingRow } from "../settings/parts";
import { type BotMemory, BotMemoryDocCard, docCounts } from "./BotSideMemorySection";
import type { BotPatch } from "./bot-actions";
import type { MemoryLayer } from "./unified-memory-doc";

type T = ReturnType<typeof useT>;
type Save = (patch: BotPatch) => void;
const BOT_DEFAULT_MODEL = "__bot_default_model__";

const fail = (error: unknown) =>
	pushToast("error", "bots.v2.failed", String((error as Error)?.message ?? error));

/** 文本框：本地编辑，失焦且有变化时才保存（避免每个字都写一次文件） */
function useDraftText(value: string, onCommit: (next: string) => void) {
	const [text, setText] = useState(value);
	useEffect(() => setText(value), [value]);
	return { value: text, onChange: setText, onBlur: () => text !== value && onCommit(text) };
}

export function BasicsSection({
	detail,
	readOnly,
	save,
}: {
	detail: BotDetail;
	readOnly: boolean;
	save: Save;
}) {
	const t = useT();
	const name = useDraftText(detail.name, (next) => next.trim() && save({ name: next.trim() }));
	const role = useDraftText(detail.description, (next) => save({ description: next.trim() }));
	const models = useSessionsStore((s) => s.models);
	const modelPref = useSettingsStore((s) => s.modelPrefs?.subagentModels[detail.name] ?? "");
	const modelUnavailable = Boolean(
		modelPref && !models.some((model) => `${model.provider}/${model.id}` === modelPref),
	);
	const options = [
		{ value: modelUnavailable ? BOT_DEFAULT_MODEL : "", label: t("bots.v2.modelDefault") },
		...models.map((m) => ({ value: `${m.provider}/${m.id}`, label: `${m.providerName} · ${m.label}` })),
	];
	return (
		<>
			<GroupLabel>{t("bots.v2.groupBasic")}</GroupLabel>
			<Rows>
				{detail.source !== "builtin" && !detail.overridesBuiltin && (
					<SettingRow
						title={t("bots.v2.nameRole")}
						hint={t("bots.v2.nameRoleHint")}
						control={
							<span className="v2-bot-fields">
								<label className="v2-bot-field">
									<span className="v2-bot-form-label">{t("bots.v2.nameLabel")}</span>
									<input
										className="v2-bot-input"
										aria-label={t("bots.v2.nameLabel")}
										placeholder={t("bots.v2.namePlaceholder")}
										disabled={readOnly}
										{...nameProps(name)}
									/>
								</label>
								<label className="v2-bot-field">
									<span className="v2-bot-form-label">{t("bots.v2.roleLabel")}</span>
									<input
										className="v2-bot-input is-wide"
										aria-label={t("bots.v2.roleLabel")}
										placeholder={t("bots.v2.rolePlaceholder")}
										disabled={readOnly}
										{...nameProps(role)}
									/>
								</label>
							</span>
						}
					/>
				)}
				<SettingRow
					title={t("bots.v2.modelTitle")}
					hint={t("bots.v2.modelHint")}
					control={
						<Select
							label={t("bots.v2.modelTitle")}
							value={modelUnavailable ? "" : modelPref}
							placeholder={
								modelUnavailable ? t("settings.v2.providers.modelDisabled", { model: modelPref }) : undefined
							}
							options={options}
							onChange={(next) =>
								void useSettingsStore
									.getState()
									.setSubagentModel(detail.name, next === BOT_DEFAULT_MODEL ? null : next || null)
									.catch(fail)
							}
						/>
					}
				/>
			</Rows>
		</>
	);
}

function nameProps(draft: ReturnType<typeof useDraftText>) {
	return {
		value: draft.value,
		onChange: (e: { target: { value: string } }) => draft.onChange(e.target.value),
		onBlur: draft.onBlur,
	};
}

/** soul.md 摘要：去掉标题行后的前两行正文。 */
function soulSummary(prompt: string): string {
	return prompt
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("#"))
		.slice(0, 2)
		.join(" ");
}

/** 中栏 soul.md 设置行：超链接 + 路径 / 统计 / 摘要；点开在右栏渲染、编辑与保存（与记忆同一形式）。 */
export function SoulSection({
	detail,
	onOpen,
	onRestore,
}: {
	detail: BotDetail;
	onOpen: () => void;
	onRestore?: () => void;
}) {
	const t = useT();
	const openInEditor = () =>
		detail.path && void getPi().fileAction("openInEditor", detail.path, null, null).catch(fail);
	const shortPath = detail.path?.split(/[\\/]/u).slice(-2).join("/");
	const summary = soulSummary(detail.prompt);
	return (
		<>
			<GroupLabel>{t("bots.v2.groupSoul")}</GroupLabel>
			<div className="v2-bot-soul" data-testid="v2-bot-soul-row">
				<div className="v2-bot-soul-main">
					<button
						type="button"
						className="v2-bot-link v2-bot-soul-link"
						title={t("bots.v2.soulLinkTitle")}
						onClick={onOpen}
					>
						SOUL.md
					</button>
					<span className="v2-bot-soul-path tabular-nums" title={detail.path ?? undefined}>
						{shortPath ? `${shortPath} · ` : ""}
						{t("bots.v2.soulCount", docCounts(detail.prompt))}
					</span>
					{summary && <p className="v2-bot-soul-summary">{summary}</p>}
				</div>
				<span className="v2-bot-soul-actions">
					<button type="button" onClick={onOpen}>
						{t("bots.v2.soulViewSide")}
					</button>
					{detail.path && (
						<button type="button" onClick={openInEditor}>
							{t("bots.v2.openEditor")}
						</button>
					)}
					{onRestore && (
						<button type="button" onClick={onRestore}>
							{t("bots.v2.restoreDefault")}
						</button>
					)}
				</span>
			</div>
		</>
	);
}

function memoryOptions(t: T) {
	return [
		{ value: "off" as BotMemoryMode, label: t("bots.v2.memOff") },
		{ value: "read" as BotMemoryMode, label: t("bots.v2.memRead") },
		{ value: "readwrite" as BotMemoryMode, label: t("bots.v2.memReadwrite") },
	];
}

export function MemorySection({
	detail,
	cwd,
	readOnly,
	save,
	memory,
	onOpenMemoryDoc,
}: {
	detail: BotDetail;
	cwd: string | null;
	readOnly: boolean;
	save: Save;
	memory: BotMemory;
	onOpenMemoryDoc: (scope: MemoryLayer) => void;
}) {
	const t = useT();
	const access = detail.memoryAccess;
	const set = (layer: "global" | "project") => (mode: BotMemoryMode) =>
		!readOnly && save({ memoryAccess: { ...access, [layer]: mode } });
	const opts = memoryOptions(t);
	const layers = [
		{ value: "project" as const, label: t("bots.v2.layerProject") },
		{ value: "global" as const, label: t("bots.v2.layerGlobal") },
	];
	return (
		<>
			<GroupLabel>{t("bots.v2.groupMemory")}</GroupLabel>
			<Rows>
				<SettingRow
					title={<TitleWithTag title={t("bots.v2.memGlobal")} tag={t("bots.v2.memGlobalTag")} />}
					hint={t("bots.v2.memGlobalHint")}
					control={
						<Segmented
							label={t("bots.v2.memGlobal")}
							value={access.global}
							options={opts}
							onChange={set("global")}
						/>
					}
				/>
				<SettingRow
					title={<TitleWithTag title={t("bots.v2.memProject")} tag={t("bots.v2.memProjectTag")} />}
					hint={t("bots.v2.memProjectHint")}
					control={
						<Segmented
							label={t("bots.v2.memProject")}
							value={access.project}
							options={opts}
							onChange={set("project")}
						/>
					}
				/>
				<SettingRow
					title={t("bots.v2.memLayer")}
					hint={t("bots.v2.memLayerHint")}
					control={
						<Segmented
							label={t("bots.v2.memLayer")}
							value={detail.memory ?? "project"}
							options={layers}
							onChange={(m) => !readOnly && save({ memory: m })}
						/>
					}
				/>
			</Rows>
			<BotMemoryDocCard cwd={cwd} memory={memory} onOpen={onOpenMemoryDoc} />
		</>
	);
}

function TitleWithTag({ title, tag }: { title: string; tag: string }) {
	return (
		<span className="v2-bot-title-tag">
			{title}
			<MetaTag>{tag}</MetaTag>
		</span>
	);
}

export function PermissionSection({
	detail,
	readOnly,
	save,
}: {
	detail: BotDetail;
	readOnly: boolean;
	save: Save;
}) {
	const t = useT();
	const full = detail.permission === "full";
	return (
		<>
			<GroupLabel>{t("bots.v2.groupPermission")}</GroupLabel>
			<Rows>
				<SettingRow
					title={
						<TitleWithTag
							title={t("bots.v2.permTitle")}
							tag={full ? t("bots.v2.permHigh") : t("bots.v2.permRecommended")}
						/>
					}
					hint={t("bots.v2.permHint")}
					control={
						<Segmented
							label={t("bots.v2.permTitle")}
							value={detail.permission}
							options={[
								{ value: "ask" as BotPermission, label: t("bots.v2.permAsk") },
								{ value: "full" as BotPermission, label: t("bots.v2.permFull") },
							]}
							onChange={(permission) => !readOnly && save({ permission })}
						/>
					}
				>
					{full && <InlineBanner tone="warn">{t("bots.v2.permWarn", { name: detail.name })}</InlineBanner>}
				</SettingRow>
			</Rows>
		</>
	);
}

export function ScheduleSummary({ detail }: { detail: BotDetail }) {
	const t = useT();
	return (
		<>
			<GroupLabel>{t("bots.v2.groupSchedule")}</GroupLabel>
			<div className="v2-bot-schedule">
				{detail.schedule.length ? (
					<ul>
						{detail.schedule.map((entry) => (
							<li key={`${entry.name}-${entry.time}`} className={entry.enabled ? "" : "is-off"}>
								<span>{entry.name}</span>
								<span className="tabular-nums">{entry.time}</span>
							</li>
						))}
					</ul>
				) : (
					<p>{t("bots.v2.scheduleNone")}</p>
				)}
				{detail.playbooks.length > 0 && (
					<p>
						{t("bots.v2.playbooksLabel")}：{detail.playbooks.join("、")}
					</p>
				)}
				<p className="v2-bot-note">{t("bots.v2.scheduleNote")}</p>
			</div>
		</>
	);
}
