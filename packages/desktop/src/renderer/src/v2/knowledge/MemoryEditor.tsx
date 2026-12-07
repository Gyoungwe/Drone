import {
	MEMORY_SOURCE_KINDS,
	type MemoryCreateInput,
	type MemoryEditPatch,
	type MemoryEntryView,
	type MemorySource,
	type MemorySourceKind,
} from "@drone/shared";
import { useState } from "react";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { Segmented, Select, V2Button } from "../primitives";

/** 记一条 / 改一条（弹窗卡片模板）：层（只在新建时选）、类型（事实 / 判断）、标题、内容。 */

type Layer = MemoryCreateInput["layer"];
type Claim = MemoryCreateInput["claim"];

export type MemoryEditorMode =
	| { kind: "create"; projectAvailable: boolean }
	| { kind: "edit"; entry: MemoryEntryView };

function initial(mode: MemoryEditorMode) {
	if (mode.kind === "edit") {
		const { entry } = mode;
		return {
			layer: entry.layer,
			claim: entry.claim ?? entry.reviewAs,
			title: entry.title,
			body: entry.body,
			sources: [...(entry.sources ?? [])] as MemorySource[],
		};
	}
	const layer: Layer = mode.projectAvailable ? "project" : "global";
	return { layer, claim: "fact" as Claim, title: "", body: "", sources: [] as MemorySource[] };
}

type Form = ReturnType<typeof initial>;

export function MemorySourcesEditor({
	sources,
	onChange,
}: {
	sources: readonly MemorySource[];
	onChange: (next: MemorySource[]) => void;
}) {
	const t = useT();
	const [kind, setKind] = useState<MemorySourceKind>("doi");
	const [ref, setRef] = useState("");
	const [label, setLabel] = useState("");
	const add = () => {
		const trimmed = ref.trim();
		if (!trimmed || sources.length >= 16) return;
		const next: MemorySource = label.trim()
			? { kind, ref: trimmed, label: label.trim() }
			: { kind, ref: trimmed };
		onChange([...sources, next]);
		setRef("");
		setLabel("");
	};
	return (
		<div className="v2-cap-label" data-testid="v2-kn-editor-sources">
			<span>{t("memoryPage.v2.memory.sourcesLabel")}</span>
			{sources.length > 0 && (
				<ul className="v2-kn-editor-source-list">
					{sources.map((src, index) => (
						<li key={`${src.kind}:${src.ref}:${src.label ?? ""}`} className="v2-kn-editor-source-item">
							<span className="v2-kn-source-kind">{t(`memoryPage.v2.memory.sourceKind.${src.kind}`)}</span>
							<span className="v2-kn-source-ref">{src.label ? `${src.label} (${src.ref})` : src.ref}</span>
							<V2Button
								variant="link"
								size="xs"
								onClick={() => onChange(sources.filter((_, i) => i !== index))}
							>
								{t("common.delete")}
							</V2Button>
						</li>
					))}
				</ul>
			)}
			<div className="v2-kn-editor-source-add">
				<Select
					size="sm"
					label={t("memoryPage.v2.memory.sourceKindLabel")}
					value={kind}
					options={MEMORY_SOURCE_KINDS.map((k) => ({
						value: k,
						label: t(`memoryPage.v2.memory.sourceKind.${k}`),
					}))}
					onChange={(val) => setKind(val as MemorySourceKind)}
				/>
				<input
					className="v2-cap-field is-plain"
					placeholder={t("memoryPage.v2.memory.sourceRefPlaceholder")}
					value={ref}
					onChange={(e) => setRef(e.target.value)}
				/>
				<input
					className="v2-cap-field is-plain"
					placeholder={t("memoryPage.v2.memory.sourceLabelPlaceholder")}
					value={label}
					onChange={(e) => setLabel(e.target.value)}
				/>
				<V2Button size="sm" disabled={!ref.trim()} onClick={add}>
					{t("memoryPage.v2.memory.sourceAdd")}
				</V2Button>
			</div>
		</div>
	);
}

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
			{(mode.kind === "create" || mode.entry.kind === "file") && (
				<MemorySourcesEditor sources={form.sources} onChange={(sources) => onChange({ ...form, sources })} />
			)}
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
	const supportsSources = mode.kind === "create" || mode.entry.kind === "file";
	const submit = () => {
		if (!valid || busy) return;
		const fields = {
			title: form.title.trim(),
			body: form.body,
			claim: form.claim,
			...(supportsSources && (form.sources.length > 0 || mode.kind === "edit")
				? { sources: form.sources }
				: {}),
		};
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
