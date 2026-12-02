import type { MemoryCreateInput, MemoryEditPatch, MemoryEntryView } from "@drone/shared";
import { useState } from "react";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { Segmented } from "../settings/parts";

/** 记一条 / 改一条（弹窗卡片模板）：层（只在新建时选）、类型（事实 / 判断）、标题、内容。 */

type Layer = MemoryCreateInput["layer"];
type Claim = MemoryCreateInput["claim"];

export type MemoryEditorMode =
	| { kind: "create"; projectAvailable: boolean }
	| { kind: "edit"; entry: MemoryEntryView };

function initial(mode: MemoryEditorMode) {
	if (mode.kind === "edit") {
		const { entry } = mode;
		return { layer: entry.layer, claim: entry.claim ?? entry.reviewAs, title: entry.title, body: entry.body };
	}
	const layer: Layer = mode.projectAvailable ? "project" : "global";
	return { layer, claim: "fact" as Claim, title: "", body: "" };
}

type Form = ReturnType<typeof initial>;

function MemoryFields({
	mode,
	form,
	onChange,
}: {
	mode: MemoryEditorMode;
	form: Form;
	onChange: (form: Form) => void;
}) {
	const t = useT();
	const layers = [
		...(mode.kind === "create" && mode.projectAvailable
			? [{ value: "project" as Layer, label: t("memoryPage.layer.projectShort") }]
			: []),
		{ value: "global" as Layer, label: t("memoryPage.layer.global") },
	];
	return (
		<div className="v2-cap-form">
			{mode.kind === "create" && (
				<div className="v2-cap-form-row">
					<span>{t("memoryPage.v2.memory.layerLabel")}</span>
					<Segmented
						label={t("memoryPage.v2.memory.layerLabel")}
						value={form.layer}
						options={layers}
						onChange={(layer) => onChange({ ...form, layer })}
					/>
				</div>
			)}
			<div className="v2-cap-form-row">
				<span>{t("memoryPage.v2.memory.claimLabel")}</span>
				<Segmented
					label={t("memoryPage.v2.memory.claimLabel")}
					value={form.claim}
					options={[
						{ value: "fact" as Claim, label: t("memoryPage.claim.fact") },
						{ value: "judgment" as Claim, label: t("memoryPage.claim.judgment") },
					]}
					onChange={(claim) => onChange({ ...form, claim })}
				/>
			</div>
			<label className="v2-cap-label">
				{t("memoryPage.fieldTitle")}
				<input
					className="v2-cap-field is-plain"
					maxLength={160}
					placeholder={t("memoryPage.v2.memory.titlePlaceholder")}
					value={form.title}
					onChange={(e) => onChange({ ...form, title: e.target.value })}
				/>
			</label>
			<label className="v2-cap-label">
				{t("memoryPage.fieldBody")}
				<textarea
					className="v2-cap-field is-plain v2-kn-memory-area"
					rows={6}
					maxLength={20000}
					placeholder={t("memoryPage.v2.memory.bodyPlaceholder")}
					value={form.body}
					onChange={(e) => onChange({ ...form, body: e.target.value })}
				/>
			</label>
		</div>
	);
}

export function MemoryEditor({
	mode,
	busy,
	onClose,
	onCreate,
	onEdit,
}: {
	mode: MemoryEditorMode;
	busy: boolean;
	onClose: () => void;
	onCreate: (input: MemoryCreateInput) => void;
	onEdit: (entry: MemoryEntryView, patch: MemoryEditPatch) => void;
}) {
	const t = useT();
	const [form, setForm] = useState(() => initial(mode));
	const valid = form.title.trim().length > 0;
	const submit = () => {
		if (!valid || busy) return;
		const fields = { title: form.title.trim(), body: form.body, claim: form.claim };
		if (mode.kind === "edit") onEdit(mode.entry, fields);
		else onCreate({ ...fields, layer: form.layer, kind: "file", type: "project" });
	};
	return (
		<EditorialModal
			open
			title={t(mode.kind === "edit" ? "memoryPage.v2.memory.editTitle" : "memoryPage.v2.memory.addTitle")}
			subtitle={t(
				mode.kind === "edit" ? "memoryPage.v2.memory.editSubtitle" : "memoryPage.v2.memory.addSubtitle",
			)}
			onClose={onClose}
			onSubmit={submit}
			actions={[
				{ label: t("common.cancel"), variant: "secondary", onClick: onClose },
				{
					label: t("memoryPage.v2.memory.save"),
					variant: "primary",
					type: "submit",
					disabled: !valid || busy,
					onClick: submit,
				},
			]}
		>
			<MemoryFields mode={mode} form={form} onChange={setForm} />
		</EditorialModal>
	);
}
