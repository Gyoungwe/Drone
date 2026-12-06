import type { RouteHint } from "@drone/shared";
import { useState } from "react";
import { useI18nStore, useT } from "../../i18n";
import { openSettingsToJev } from "../settings/jev-focus-store";
import "./jev-route-note.css";

const DOMAIN_LABELS_ZH: Readonly<Record<string, string>> = {
	"single-cell-omics": "单细胞与转录组",
	genomics: "基因组与序列进化",
	"chem-protein-drug": "蛋白、化学与药物",
	"stats-ml": "统计与机器学习",
	"imaging-medical": "影像与医学",
	"physics-geo-materials": "物理、地理与材料",
	"data-compute": "数据与算力管线",
	"figures-presentation": "绘图与展示",
	"literature-web": "文献与联网检索",
	"bio-databases": "生物数据库",
	"writing-review": "写作与审稿",
	"research-planning": "研究规划",
	"lab-engineering": "实验平台与工程",
	"knowledge-base": "知识库",
	"external-apps": "外部应用与 MCP",
	other: "其他",
};

const DOMAIN_LABELS_EN: Readonly<Record<string, string>> = {
	"single-cell-omics": "Single-cell & Transcriptomics",
	genomics: "Genomics & Phylogenetics",
	"chem-protein-drug": "Protein, Chemistry & Drug",
	"stats-ml": "Statistics & ML",
	"imaging-medical": "Imaging & Medical",
	"physics-geo-materials": "Physics, Geo & Materials",
	"data-compute": "Data & Compute",
	"figures-presentation": "Figures & Slides",
	"literature-web": "Literature & Web",
	"bio-databases": "Bio Databases",
	"writing-review": "Writing & Review",
	"research-planning": "Research Planning",
	"lab-engineering": "Lab & Engineering",
	"knowledge-base": "Knowledge Base",
	"external-apps": "External Apps & MCP",
	other: "Other",
};

function domainLabel(id: string, lang: string): string {
	const map = lang === "en" ? DOMAIN_LABELS_EN : DOMAIN_LABELS_ZH;
	return map[id] ?? id;
}

/**
 * 会话内触发 Jev 科研路由时的就近微提示条（Quiet Monochrome 去框化细线胶囊）。
 * 仅在 `route.source === "jev"` 时渲染：显示命中领域、置信度，可展开查看注入模型的轻量摘要，并一键直达 Jev 设置。
 */
export function JevRouteNote({ route }: { route: RouteHint }) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const [open, setOpen] = useState(false);
	const domainsText = route.domains.length
		? route.domains.map((id) => domainLabel(id, language)).join(" · ")
		: t("message.v2.jevRoute.general");
	const pct = `${Math.round(route.confidence * 100)}%`;
	const hasDetail = route.text.trim().length > 0;

	return (
		<div className="v2-jev-route msg-enter" role="note" data-testid="v2-jev-route-note">
			<div className="v2-jev-route-bar">
				<button
					type="button"
					className="v2-jev-route-toggle"
					aria-expanded={hasDetail ? open : undefined}
					disabled={!hasDetail}
					onClick={() => hasDetail && setOpen((prev) => !prev)}
					data-testid="v2-jev-route-toggle"
				>
					<span className="v2-jev-route-dot" aria-hidden="true" />
					<span className="v2-jev-route-badge">{t("message.v2.jevRoute.badge")}</span>
					<span className="v2-jev-route-sep" aria-hidden="true">
						·
					</span>
					<span className="v2-jev-route-domains">{domainsText}</span>
					<span className="v2-jev-route-conf">{pct}</span>
					{hasDetail && (
						<svg
							className={`v2-jev-route-chev${open ? " is-open" : ""}`}
							width="11"
							height="11"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="2"
							strokeLinecap="round"
							strokeLinejoin="round"
							aria-hidden="true"
						>
							<path d="m6 9 6 6 6-6" />
						</svg>
					)}
				</button>
				<button
					type="button"
					className="v2-jev-route-settings"
					onClick={() => openSettingsToJev()}
					data-testid="v2-jev-route-settings-btn"
				>
					{t("message.v2.jevRoute.settings")}
				</button>
			</div>
			{open && hasDetail && (
				<div className="v2-jev-route-detail" data-testid="v2-jev-route-detail">
					{route.text}
				</div>
			)}
		</div>
	);
}
