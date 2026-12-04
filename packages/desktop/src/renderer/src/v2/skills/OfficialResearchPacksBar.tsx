import type { ResearchSkillUpdatePack, ResearchSkillUpdateState } from "@drone/shared";
import { useEffect, useRef } from "react";
import { useT } from "../../i18n";
import { useResearchSkillUpdateStore } from "../../stores/research-skill-update";
import { reportFailure } from "./skill-actions";

function formatPacksSummary(
	packs: readonly ResearchSkillUpdatePack[] | undefined,
	t: ReturnType<typeof useT>,
): string {
	if (!packs || packs.length === 0 || packs.every((pack) => !pack.installedCommit)) {
		return t("skillsConnections.v2.officialPacks.notInstalled");
	}
	return packs
		.map((pack) =>
			pack.installedCommit
				? t("skillsConnections.v2.officialPacks.packInstalled", {
						id: pack.id,
						commit: pack.installedCommit.slice(0, 7),
						count: pack.skillCount ?? 0,
					})
				: t("skillsConnections.v2.officialPacks.packNotInstalled", { id: pack.id }),
		)
		.join(" · ");
}

function phaseBadge(state: ResearchSkillUpdateState | null, t: ReturnType<typeof useT>) {
	if (!state) return null;
	if (state.phase === "available") {
		return (
			<span className="v2-cap-warn">
				<span className="v2-cap-dot" aria-hidden="true" />
				{t("skillsConnections.v2.officialPacks.available")}
			</span>
		);
	}
	if (state.phase === "up-to-date" || state.phase === "ready") {
		const key =
			state.phase === "ready"
				? "skillsConnections.v2.officialPacks.ready"
				: "skillsConnections.v2.officialPacks.upToDate";
		return (
			<span className="v2-cap-ok">
				<span className="v2-cap-dot" aria-hidden="true" />
				{t(key)}
			</span>
		);
	}
	return null;
}

function statusLine(state: ResearchSkillUpdateState | null, t: ReturnType<typeof useT>): string {
	if (state?.phase === "checking") return t("skillsConnections.v2.officialPacks.checking");
	if (state?.phase === "downloading") {
		return t("skillsConnections.v2.officialPacks.downloading", { percent: state.percent });
	}
	return formatPacksSummary(state?.packs, t);
}

/** 官方研究技能包（Nature / Scientific）手动检查与安装/更新操作行；绝不在启动或定时自动联网。 */
export function OfficialResearchPacksBar({ onInstalled }: { onInstalled: () => void }) {
	const t = useT();
	const state = useResearchSkillUpdateStore((s) => s.state);
	const prevPhase = useRef<ResearchSkillUpdateState["phase"] | null>(null);

	useEffect(() => {
		void useResearchSkillUpdateStore
			.getState()
			.loadStatus()
			.catch(() => undefined);
	}, []);

	useEffect(() => {
		if (state?.phase === "ready" && prevPhase.current !== "ready") {
			onInstalled();
		}
		prevPhase.current = state?.phase ?? null;
	}, [state?.phase, onInstalled]);

	const busy = state?.phase === "checking" || state?.phase === "downloading";
	const needsInstall =
		state?.phase === "available" ||
		!state?.packs ||
		state.packs.some((pack) => !pack.installedCommit || pack.updateAvailable);

	const onCheck = () => {
		void useResearchSkillUpdateStore.getState().check().catch(reportFailure);
	};
	const onUpdate = () => {
		void useResearchSkillUpdateStore.getState().update().catch(reportFailure);
	};

	return (
		<div className="v2-cap-item" data-testid="v2-official-research-packs">
			<div className="v2-cap-row">
				<div className="v2-cap-main">
					<div className="v2-cap-title">
						<span className="v2-cap-name">{t("skillsConnections.v2.officialPacks.title")}</span>
						<span className="v2-cap-type">{t("skillsConnections.v2.officialPacks.type")}</span>
						{phaseBadge(state, t)}
					</div>
					<div className="v2-cap-desc">{statusLine(state, t)}</div>
					{state?.phase === "error" && <div className="v2-cap-error">{state.message}</div>}
				</div>
				<div className="v2-cap-actions">
					<button type="button" className="v2-cap-btn" disabled={busy} onClick={onCheck}>
						{t("skillsConnections.v2.officialPacks.checkBtn")}
					</button>
					<button
						type="button"
						className={`v2-cap-btn${needsInstall ? " is-primary" : ""}`}
						disabled={busy}
						onClick={onUpdate}
					>
						{t("skillsConnections.v2.officialPacks.installOrUpdateBtn")}
					</button>
				</div>
			</div>
		</div>
	);
}
