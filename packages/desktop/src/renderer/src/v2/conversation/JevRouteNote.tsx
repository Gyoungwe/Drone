import type { RouteHint } from "@drone/shared";
import { useState } from "react";
import { useI18nStore, useT } from "../../i18n";
import { MetaTag, V2Button } from "../primitives";
import { openSettingsToJev } from "../settings/jev-focus-store";
import { domainLabel } from "./process-context-steps";
import "./jev-route-note.css";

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
					<MetaTag>{t("message.v2.jevRoute.badge")}</MetaTag>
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
				<V2Button
					variant="link"
					size="xs"
					onClick={() => openSettingsToJev()}
					data-testid="v2-jev-route-settings-btn"
				>
					{t("message.v2.jevRoute.settings")}
				</V2Button>
			</div>
			{open && hasDetail && (
				<div className="v2-jev-route-detail" data-testid="v2-jev-route-detail">
					{route.text}
				</div>
			)}
		</div>
	);
}
