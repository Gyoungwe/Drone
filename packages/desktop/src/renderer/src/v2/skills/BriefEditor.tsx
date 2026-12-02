import { RESOURCE_BRIEF_MAX, type ResourceBriefInput, resourceBriefKey } from "@drone/shared";
import { useState } from "react";
import { useT } from "../../i18n";
import { useBriefStore } from "./brief-store";
import { reportFailure } from "./skill-actions";

/** 资源简介薄层的抽屉部件：原文（只读）+ 一句中文简介（可改；清空保存 = 交回模型重新生成）。 */
export function BriefEditor({ input, original }: { input: ResourceBriefInput; original: string }) {
	const t = useT();
	const brief = useBriefStore((s) => s.briefs[resourceBriefKey(input)]);
	const current = brief?.fresh ? brief.zh : "";
	const [draft, setDraft] = useState(current);
	const [busy, setBusy] = useState(false);
	const save = () => {
		setBusy(true);
		void useBriefStore
			.getState()
			.save(input, draft)
			.catch(reportFailure)
			.finally(() => setBusy(false));
	};
	const hint = !brief?.fresh
		? t("skillsConnections.v2.brief.none")
		: brief.source === "user"
			? t("skillsConnections.v2.brief.byUser")
			: t("skillsConnections.v2.brief.byModel");
	return (
		<div className="v2-cap-brief" data-testid="v2-cap-brief">
			{original && <p className="v2-cap-original">{original}</p>}
			<div className="v2-cap-brief-edit">
				<input
					className="v2-cap-field is-plain"
					value={draft}
					maxLength={RESOURCE_BRIEF_MAX}
					placeholder={t("skillsConnections.v2.brief.placeholder")}
					aria-label={t("skillsConnections.v2.brief.label")}
					onChange={(event) => setDraft(event.target.value)}
				/>
				<button
					type="button"
					className="v2-cap-btn is-small"
					disabled={busy || draft.trim() === current}
					onClick={save}
				>
					{t("skillsConnections.v2.brief.save")}
				</button>
			</div>
			<span className="v2-cap-brief-hint">{hint}</span>
		</div>
	);
}
