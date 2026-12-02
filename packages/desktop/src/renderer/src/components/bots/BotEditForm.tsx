import type { BotDetail } from "@drone/shared";
import { type KeyboardEvent, type ReactNode, useId, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { BotConnectorPicker } from "./BotConnectorPicker";
import { BotAvatarPicker, BotDeleteConfirm, BotModelField, BotThinkingField } from "./BotFormParts";
import { BotScheduleEditor, scheduleValid } from "./BotScheduleEditor";
import { BotToolPicker } from "./BotToolPicker";
import { type BotFormState, draftFromForm, EMPTY_BOT_FORM, formFromDetail } from "./bot-draft";
import { botErrorText } from "./bot-errors";
import { inputClass, labelClass } from "./form-style";

export type BotFormMode = "new" | "edit" | "view";

interface FormProps {
	mode: BotFormMode;
	detail: BotDetail | null;
	onSaved: (saved: BotDetail) => void;
	onCancel: () => void;
	onCopy: () => void;
	onDeleted: () => void;
}

/**
 * 保存后同步按名字存的偏好：改了模型 / 思考强度就写新名字的那一项；都没改就重读
 * （改名时宿主已把两项偏好挪到新名字）。
 */
async function syncPrefs(name: string, form: BotFormState, initial: BotFormState): Promise<void> {
	const settings = useSettingsStore.getState();
	if (form.model !== initial.model) await settings.setSubagentModel(name, form.model || null);
	if (form.thinking !== initial.thinking) await settings.setSubagentThinking(name, form.thinking || null);
	if (form.model === initial.model && form.thinking === initial.thinking)
		useSettingsStore.setState({ modelPrefs: await getPi().getModelPrefs() });
}

function Section({ title, children }: { title: string; children: ReactNode }) {
	const id = useId();
	return (
		<section className="mt-4" aria-labelledby={id}>
			<h4 id={id} className={labelClass}>
				{title}
			</h4>
			<div className="mt-1">{children}</div>
		</section>
	);
}

/** 表单状态与保存 / 删除。 */
function useBotForm({ mode, detail, onSaved, onDeleted }: FormProps) {
	const t = useT();
	const modelPref = useSettingsStore((s) => (detail ? s.modelPrefs?.subagentModels[detail.name] : undefined));
	const thinkingPref = useSettingsStore((s) =>
		detail ? s.modelPrefs?.subagentThinking[detail.name] : undefined,
	);
	const [initial] = useState<BotFormState>(() =>
		detail ? formFromDetail(detail, { model: modelPref, thinking: thinkingPref }) : EMPTY_BOT_FORM,
	);
	const [form, setForm] = useState(initial);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [confirmingDelete, setConfirmingDelete] = useState(false);
	const run = async (work: () => Promise<void>) => {
		setBusy(true);
		setError(null);
		try {
			await work();
		} catch (err) {
			setError(botErrorText(t, err));
		} finally {
			setBusy(false);
		}
	};
	const save = () =>
		run(async () => {
			const saved = await getPi().saveBot(draftFromForm(form, mode === "edit" ? detail : null));
			await syncPrefs(saved.name, form, initial);
			onSaved(saved);
		});
	const remove = () =>
		run(async () => {
			setConfirmingDelete(false);
			if (!detail) return;
			if (await getPi().deleteBot(detail.id)) onDeleted();
			else setError(t("bots.form.deleteFailed"));
		});
	const set =
		<K extends keyof BotFormState>(key: K) =>
		(value: BotFormState[K]) =>
			setForm((current) => ({ ...current, [key]: value }));
	return { form, set, busy, error, save, remove, confirmingDelete, setConfirmingDelete };
}

type FormModel = ReturnType<typeof useBotForm>;

function NameFields({
	model,
	detail,
	mode,
}: {
	model: FormModel;
	detail: BotDetail | null;
	mode: BotFormMode;
}) {
	const t = useT();
	const readOnly = mode === "view";
	const renamed = mode === "edit" && !!detail && model.form.name.trim() !== detail.name;
	return (
		<>
			<div className="mt-3 grid grid-cols-2 gap-3">
				<label className={labelClass}>
					{t("bots.form.name")}
					<input
						className={inputClass}
						value={model.form.name}
						maxLength={80}
						readOnly={readOnly}
						onChange={(e) => model.set("name")(e.target.value)}
					/>
				</label>
				<label className={labelClass}>
					{t("bots.form.description")}
					<input
						className={inputClass}
						value={model.form.description}
						maxLength={2000}
						readOnly={readOnly}
						onChange={(e) => model.set("description")(e.target.value)}
					/>
				</label>
			</div>
			{renamed && <p className="mt-1 text-[11px] text-accent">{t("bots.form.renameHint")}</p>}
			{!readOnly && !model.form.name.trim() && (
				<p className="mt-1 text-[11px] text-ink-faint">{t("bots.form.nameRequired")}</p>
			)}
			<p className="mt-1 font-mono text-[10px] text-ink-faint">
				{detail && mode !== "new" ? t("bots.form.id", { id: detail.id }) : t("bots.form.idNew")}
			</p>
		</>
	);
}

function BodyFields({
	model,
	detail,
	readOnly,
}: {
	model: FormModel;
	detail: BotDetail | null;
	readOnly: boolean;
}) {
	const t = useT();
	const { form, set } = model;
	return (
		<>
			<Section title={t("bots.avatar.label")}>
				<BotAvatarPicker value={form.avatar} onChange={set("avatar")} readOnly={readOnly} />
			</Section>
			<label className={`${labelClass} mt-4`}>
				{t("bots.form.duty")}
				<span className="ml-2 font-normal text-ink-faint">{t("bots.form.dutyHint")}</span>
				<textarea
					className={`${inputClass} min-h-40 font-sans leading-relaxed`}
					value={form.prompt}
					maxLength={100_000}
					readOnly={readOnly}
					onChange={(e) => set("prompt")(e.target.value)}
				/>
			</label>
			<Section title={t("bots.form.playbooks")}>
				<p className="text-[12px] text-ink-2">
					{detail?.playbooks.length ? detail.playbooks.join("、") : t("bots.detail.none")}
				</p>
				<p className="text-[11px] text-ink-faint">{t("bots.form.playbooksNote")}</p>
			</Section>
			<Section title={t("bots.connectors.title")}>
				<BotConnectorPicker value={form.tools} onChange={set("tools")} readOnly={readOnly} />
			</Section>
			<Section title={t("bots.detail.tools")}>
				<BotToolPicker value={form.tools} onChange={set("tools")} readOnly={readOnly} />
			</Section>
		</>
	);
}

function SettingFields({
	model,
	detail,
	readOnly,
}: {
	model: FormModel;
	detail: BotDetail | null;
	readOnly: boolean;
}) {
	const t = useT();
	const { form, set } = model;
	return (
		<>
			<div className="mt-4 grid grid-cols-2 gap-3">
				<label className={labelClass}>
					{t("bots.form.memory")}
					<select
						className={inputClass}
						value={form.memory}
						disabled={readOnly}
						onChange={(e) => set("memory")(e.target.value as BotFormState["memory"])}
					>
						<option value="">{t("bots.form.memoryUnset")}</option>
						<option value="project">{t("bots.memory.project")}</option>
						<option value="global">{t("bots.memory.global")}</option>
					</select>
				</label>
				<BotModelField
					value={form.model}
					definitionModel={detail?.model}
					onChange={set("model")}
					readOnly={readOnly}
				/>
				<BotThinkingField
					value={form.thinking}
					model={form.model}
					onChange={set("thinking")}
					readOnly={readOnly}
				/>
			</div>
			<Section title={t("bots.detail.schedule")}>
				<BotScheduleEditor value={form.schedule} onChange={set("schedule")} readOnly={readOnly} />
			</Section>
		</>
	);
}

function FormFooter({ model, props }: { model: FormModel; props: FormProps }) {
	const t = useT();
	const { mode, detail } = props;
	const readOnly = mode === "view";
	const valid = !!model.form.name.trim() && model.form.schedule.every(scheduleValid);
	return (
		<div className="mt-3 flex flex-wrap items-center justify-end gap-2">
			{mode === "edit" && detail && (
				<button
					type="button"
					className="mr-auto rounded-lg px-3 py-2 text-[12px] text-err hover:bg-err/10"
					onClick={() => model.setConfirmingDelete(true)}
				>
					{t("bots.form.delete")}
				</button>
			)}
			<button
				type="button"
				className="rounded-lg px-3 py-2 text-[12px] text-ink-dim hover:bg-hover"
				onClick={props.onCancel}
			>
				{readOnly ? t("bots.form.close") : t("bots.form.cancel")}
			</button>
			{readOnly && detail?.source === "builtin" && (
				<button
					type="button"
					className="rounded-full bg-ink px-3 py-2 text-[12px] font-medium text-on-ink hover:bg-ink-2"
					onClick={props.onCopy}
				>
					{t("bots.form.copy")}
				</button>
			)}
			{!readOnly && (
				<button
					type="submit"
					className="rounded-full bg-ink px-3 py-2 text-[12px] font-medium text-on-ink hover:bg-ink-2 disabled:opacity-40"
					disabled={model.busy || !valid}
				>
					{model.busy ? t("bots.form.saving") : t("bots.form.save")}
				</button>
			)}
		</div>
	);
}

function formTitle(t: ReturnType<typeof useT>, mode: BotFormMode, name: string): string {
	if (mode === "new") return t("bots.form.titleNew");
	return mode === "edit" ? t("bots.form.titleEdit", { name }) : t("bots.form.titleView", { name });
}

/**
 * bot 编辑表单（新建 / 修改自己的 / 查看自带或项目里的）。样式沿用接入模型表单的写法，不复用其组件。
 * Esc 取消（焦点由调用方还给触发按钮）；保存失败的错误码翻成人话。
 */
export function BotEditForm(props: FormProps) {
	const t = useT();
	const { mode, detail } = props;
	const model = useBotForm(props);
	const readOnly = mode === "view";
	const title = formTitle(t, mode, detail?.name ?? "");
	const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
		if (event.key !== "Escape") return;
		event.preventDefault();
		if (model.confirmingDelete) model.setConfirmingDelete(false);
		else props.onCancel();
	};
	return (
		<form
			className="min-w-0 flex-1 px-6 py-5"
			aria-label={title}
			onKeyDown={onKeyDown}
			onSubmit={(event) => {
				event.preventDefault();
				if (!readOnly) void model.save();
			}}
		>
			<div className="rounded-xl border border-border p-4">
				<h3 className="text-[14px] font-semibold text-ink">{title}</h3>
				{readOnly && (
					<p className="mt-1 text-[12px] text-ink-dim">
						{detail?.source === "project" ? t("bots.form.readonlyProject") : t("bots.form.readonlyBuiltin")}
					</p>
				)}
				<NameFields model={model} detail={detail} mode={mode} />
				<BodyFields model={model} detail={detail} readOnly={readOnly} />
				<SettingFields model={model} detail={detail} readOnly={readOnly} />
				{model.error && (
					<p className="mt-3 rounded-lg bg-err/10 px-3 py-2 text-[12px] text-err" role="alert">
						{model.error}
					</p>
				)}
				{!readOnly && <p className="mt-3 text-[11px] text-ink-faint">{t("bots.form.saveNote")}</p>}
				<FormFooter model={model} props={props} />
				{model.confirmingDelete && detail && (
					<BotDeleteConfirm
						name={detail.name}
						revertsToBuiltin={detail.overridesBuiltin}
						busy={model.busy}
						onConfirm={() => void model.remove()}
						onCancel={() => model.setConfirmingDelete(false)}
					/>
				)}
			</div>
		</form>
	);
}
