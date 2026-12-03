import type { ComputeHost } from "@drone/shared";
import { useState } from "react";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import type { NewProjectInput } from "./project-space-actions";
import { PROJECT_DESCRIPTION_MAX } from "./use-project-meta";

/**
 * 新建研究项目（弹窗卡片模板）：名称（记成侧栏显示名）、一句话简介、默认算力主机；
 * 提交 = 现有 addProject()（选文件夹 + 信任确认）。模板与自动建目录还没有后端，模板项标「即将支持」且不可选。
 */
export function CreateProjectModal({
	hosts,
	busy,
	onClose,
	onCreate,
}: {
	hosts: ComputeHost[];
	busy: boolean;
	onClose: () => void;
	onCreate: (input: NewProjectInput) => void;
}) {
	const t = useT();
	const [name, setName] = useState("");
	const [description, setDescription] = useState("");
	const [defaultHost, setDefaultHost] = useState("");
	const submit = () => {
		if (!busy) onCreate({ name, description, defaultHost });
	};
	return (
		<EditorialModal
			open
			title={t("workbench.v2Projects.createTitle")}
			subtitle={t("workbench.v2Projects.createSubtitle")}
			footerHint={t("workbench.v2Projects.createHint")}
			onClose={onClose}
			onSubmit={submit}
			testId="v2-proj-create"
			actions={[
				{ label: t("common.cancel"), variant: "secondary", onClick: onClose },
				{
					label: t("workbench.v2Projects.pickFolder"),
					variant: "primary",
					type: "submit",
					disabled: busy,
					onClick: submit,
				},
			]}
		>
			<div className="v2-bot-form">
				<label className="v2-bot-form-label" htmlFor="v2-proj-new-name">
					{t("workbench.v2Projects.nameLabel")}
				</label>
				<input
					id="v2-proj-new-name"
					className="v2-bot-input is-full"
					placeholder={t("workbench.v2Projects.namePlaceholder")}
					value={name}
					onChange={(e) => setName(e.target.value)}
				/>
				<label className="v2-bot-form-label" htmlFor="v2-proj-new-desc">
					{t("workbench.v2Projects.descLabel")}
				</label>
				<input
					id="v2-proj-new-desc"
					className="v2-bot-input is-full"
					placeholder={t("workbench.v2Projects.descPlaceholder")}
					value={description}
					maxLength={PROJECT_DESCRIPTION_MAX}
					onChange={(e) => setDescription(e.target.value)}
				/>
				<label className="v2-bot-form-label" htmlFor="v2-proj-new-host">
					{t("workbench.v2Projects.hostLabel")}
				</label>
				<select
					id="v2-proj-new-host"
					className="v2-bot-input is-full"
					value={defaultHost}
					onChange={(e) => setDefaultHost(e.target.value)}
				>
					<option value="">{t("workbench.v2Projects.noHost")}</option>
					{hosts.map((h) => (
						<option key={h.id} value={h.id}>
							{h.kind === "local" ? t("workbench.v2Projects.thisMachine") : h.displayName}
						</option>
					))}
				</select>
				<span className="v2-bot-form-label">
					{t("workbench.v2Projects.templateLabel")}
					<span className="v2-proj-soon">{t("workbench.v2Projects.templateSoon")}</span>
				</span>
			</div>
		</EditorialModal>
	);
}
