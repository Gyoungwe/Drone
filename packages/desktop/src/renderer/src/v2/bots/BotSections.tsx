import type { BotDetail, BotMemoryMode, BotPermission } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { GroupLabel, Rows, Segmented, Select, SettingRow } from "../settings/parts";
import type { BotPatch } from "./bot-actions";

type T = ReturnType<typeof useT>;
type Save = (patch: BotPatch) => void;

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
	const options = [
		{ value: "", label: t("bots.v2.modelDefault") },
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
								<input
									className="v2-bot-input"
									aria-label={t("bots.v2.nameLabel")}
									disabled={readOnly}
									{...nameProps(name)}
								/>
								<input
									className="v2-bot-input is-wide"
									aria-label={t("bots.v2.roleLabel")}
									disabled={readOnly}
									{...nameProps(role)}
								/>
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
							value={modelPref}
							options={options}
							onChange={(next) =>
								void useSettingsStore
									.getState()
									.setSubagentModel(detail.name, next || null)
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

export function SoulSection({
	detail,
	readOnly,
	save,
	onRestore,
}: {
	detail: BotDetail;
	readOnly: boolean;
	save: Save;
	onRestore?: () => void;
}) {
	const t = useT();
	const soul = useDraftText(detail.prompt, (next) => save({ prompt: next }));
	const openInEditor = () =>
		detail.path && void getPi().fileAction("openInEditor", detail.path, null, null).catch(fail);
	return (
		<>
			<GroupLabel>{t("bots.v2.groupSoul")}</GroupLabel>
			<div className="v2-bot-soul">
				<div className="v2-bot-soul-bar">
					<span className="v2-bot-soul-path">{detail.path ?? "soul.md"}</span>
					<span className="v2-bot-soul-actions">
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
				<textarea
					className="v2-bot-soul-text"
					spellCheck={false}
					aria-label={t("bots.v2.soulLabel")}
					readOnly={readOnly}
					value={soul.value}
					onChange={(e) => soul.onChange(e.target.value)}
					onBlur={soul.onBlur}
				/>
				<div className="v2-bot-soul-foot tabular-nums">
					<span>{t("bots.v2.soulFooter")}</span>
					<span>
						{t("bots.v2.soulCount", { lines: soul.value.split("\n").length, chars: soul.value.length })}
					</span>
				</div>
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
	readOnly,
	save,
}: {
	detail: BotDetail;
	readOnly: boolean;
	save: Save;
}) {
	const t = useT();
	const access = detail.memoryAccess;
	const set = (layer: "global" | "project") => (mode: BotMemoryMode) =>
		!readOnly && save({ memoryAccess: { ...access, [layer]: mode } });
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
							options={memoryOptions(t)}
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
							options={memoryOptions(t)}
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
							options={[
								{ value: "project", label: t("bots.v2.layerProject") },
								{ value: "global", label: t("bots.v2.layerGlobal") },
							]}
							onChange={(memory) => !readOnly && save({ memory })}
						/>
					}
				/>
			</Rows>
		</>
	);
}

function TitleWithTag({ title, tag }: { title: string; tag: string }) {
	return (
		<span className="v2-bot-title-tag">
			{title}
			<span className="v2-bot-tag">{tag}</span>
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
					{full && <p className="v2-bot-warn">{t("bots.v2.permWarn", { name: detail.name })}</p>}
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
