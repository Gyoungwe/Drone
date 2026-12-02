import { SUBAGENT_THINKING_LEVELS, type SubagentThinkingLevel } from "@drone/shared";
import { type KeyboardEvent, useEffect, useRef } from "react";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { Button } from "../ui/Button";
import { PromptCard, PromptKbd } from "../ui/PromptCard";
import { BotAvatar } from "./BotAvatar";
import { inputClass, labelClass } from "./form-style";
import { BOT_AVATAR_KINDS, type BotAvatarKind } from "./insect-art";

/**
 * 「用哪个模型」：写的是现有按名字存的模型偏好（与设置页原来的逐智能体面板同一份数据）。
 * 空 = 不覆盖：有定义文件里写的就用它，否则跟随当前对话。
 */
export function BotModelField({
	value,
	definitionModel,
	onChange,
	readOnly,
}: {
	value: string;
	definitionModel?: string;
	onChange: (model: string) => void;
	readOnly: boolean;
}) {
	const t = useT();
	const models = useSessionsStore((s) => s.models);
	const known = !value || models.some((model) => `${model.provider}/${model.id}` === value);
	return (
		<label className={labelClass}>
			{t("bots.form.model")}
			<select
				className={inputClass}
				value={value}
				disabled={readOnly}
				onChange={(e) => onChange(e.target.value)}
			>
				<option value="">
					{definitionModel
						? t("bots.form.modelDefinition", { model: definitionModel })
						: t("bots.form.modelInherit")}
				</option>
				{!known && <option value={value}>{t("bots.form.modelUnavailable", { model: value })}</option>}
				{models.map((model) => (
					<option key={`${model.provider}/${model.id}`} value={`${model.provider}/${model.id}`}>
						{model.providerName} · {model.label}
					</option>
				))}
			</select>
		</label>
	);
}

/**
 * 「思考强度」：和模型一样写按名字存的偏好（与设置页原来的逐智能体面板同一份、同一组选项与文字）。
 * 选了模型时只列它支持的档位；已存的档位不被支持时照旧列出并标注。
 */
export function BotThinkingField({
	value,
	model,
	onChange,
	readOnly,
}: {
	value: SubagentThinkingLevel | "";
	model: string;
	onChange: (level: SubagentThinkingLevel | "") => void;
	readOnly: boolean;
}) {
	const t = useT();
	const models = useSessionsStore((s) => s.models);
	const selected = models.find((entry) => `${entry.provider}/${entry.id}` === model);
	const supported = selected?.thinkingLevels?.length ? selected.thinkingLevels : SUBAGENT_THINKING_LEVELS;
	return (
		<label className={labelClass}>
			{t("settings.models.agentThinking")}
			<select
				className={inputClass}
				value={value}
				disabled={readOnly}
				onChange={(e) => onChange(e.target.value as SubagentThinkingLevel | "")}
			>
				<option value="">{t("settings.models.inheritThinking")}</option>
				{value && !supported.includes(value) && (
					<option value={value}>
						{value} · {t("settings.models.unavailable")}
					</option>
				)}
				{SUBAGENT_THINKING_LEVELS.filter((level) => supported.includes(level)).map((level) => (
					<option key={level} value={level}>
						{level}
					</option>
				))}
			</select>
		</label>
	);
}

/** 形象：五种里选一个（可以和别的 bot 重复，靠名字区分）。 */
export function BotAvatarPicker({
	value,
	onChange,
	readOnly,
}: {
	value: BotAvatarKind;
	onChange: (kind: BotAvatarKind) => void;
	readOnly: boolean;
}) {
	const t = useT();
	return (
		<div role="radiogroup" aria-label={t("bots.avatar.label")} className="mt-1 flex flex-wrap gap-2">
			{BOT_AVATAR_KINDS.map((kind) => (
				<label
					key={kind}
					className={`flex cursor-pointer flex-col items-center gap-1 rounded-lg border px-2 py-2 text-[11px] ${
						kind === value ? "border-ink text-ink" : "border-border text-ink-dim"
					}`}
				>
					<input
						type="radio"
						name="bot-avatar"
						className="sr-only"
						value={kind}
						checked={kind === value}
						disabled={readOnly}
						onChange={() => onChange(kind)}
					/>
					<BotAvatar kind={kind} />
					{t(`bots.avatar.${kind}`)}
				</label>
			))}
		</div>
	);
}

/** 删除前的确认（就地展开，不另开窗）；删掉的是覆盖自带的那份时，说明会回到自带的版本。 */
export function BotDeleteConfirm({
	name,
	revertsToBuiltin,
	busy,
	onConfirm,
	onCancel,
}: {
	name: string;
	revertsToBuiltin: boolean;
	busy: boolean;
	onConfirm: () => void;
	onCancel: () => void;
}) {
	const t = useT();
	const cancelRef = useRef<HTMLButtonElement>(null);
	useEffect(() => cancelRef.current?.focus(), []);
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key === "Enter") {
			event.preventDefault();
			event.stopPropagation();
		} else if (event.key === "Escape") onCancel();
	};
	return (
		<PromptCard
			tone="danger"
			role="alertdialog"
			ariaModal={false}
			ariaLabel={t("bots.form.deleteTitle", { name })}
			title={t("bots.form.deleteTitle", { name })}
			className="mt-3"
			onKeyDown={onKeyDown}
			footer={
				<>
					<Button ref={cancelRef} size="sm" variant="secondary" onClick={onCancel}>
						{t("bots.form.cancel")}
						<PromptKbd>Esc</PromptKbd>
					</Button>
					<Button size="sm" variant="danger" disabled={busy} onClick={onConfirm}>
						{t("bots.form.deleteConfirm")}
					</Button>
				</>
			}
		>
			<p className="text-ink-dim">{t("bots.form.deleteBody")}</p>
			{revertsToBuiltin && <p className="mt-1 text-ink-dim">{t("bots.form.deleteRevert")}</p>}
		</PromptCard>
	);
}
