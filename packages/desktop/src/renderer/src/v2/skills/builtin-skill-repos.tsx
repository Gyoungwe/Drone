import {
	RESEARCH_SKILL_SOURCES,
	type ResearchSkillUpdatePack,
	type ResearchSkillUpdateState,
} from "@drone/shared";
import { useEffect, useMemo, useRef } from "react";
import type { Language } from "../../i18n";
import { useI18nStore } from "../../i18n";
import { useResearchSkillUpdateStore } from "../../stores/research-skill-update";
import type { CapItem } from "./capability-items";
import { reportFailure } from "./skill-actions";

/** 过滤因许可证原因清空的 anthropic-office，只展示真实有效的上游科研技能仓库。 */
const HIDDEN_PACK_IDS = new Set(["anthropic-office"]);

const REPO_DISPLAY_NAMES: Readonly<Record<string, string>> = {
	nature: "Nature Skills",
};

export interface BuiltinPackMeta {
	id: string;
	installed: boolean;
	updateAvailable: boolean;
	busy: boolean;
}

function defaultPacks(): ResearchSkillUpdatePack[] {
	return RESEARCH_SKILL_SOURCES.filter((src) => !HIDDEN_PACK_IDS.has(src.id)).map((src) => ({
		id: src.id as ResearchSkillUpdatePack["id"],
		repository: src.repository,
		installedCommit: null,
		skillCount: 0,
	}));
}

function packDescription(
	pack: ResearchSkillUpdatePack,
	state: ResearchSkillUpdateState | null,
	language: Language,
): string {
	const isZh = language === "zh";
	if (state?.phase === "checking") {
		return isZh ? "正在检查上游仓库更新…" : "Checking upstream repository…";
	}
	if (state?.phase === "downloading") {
		return isZh
			? `正在按需下载并安装（${state.percent}%）…`
			: `Downloading and installing (${state.percent}%)…`;
	}
	if (pack.installedCommit) {
		const shortCommit = pack.installedCommit.slice(0, 7);
		const count = pack.skillCount ?? 0;
		return isZh
			? `已安装 ${count} 个技能 · 版本 ${shortCommit}`
			: `${count} skills installed · commit ${shortCommit}`;
	}
	return isZh
		? "未下载 · 点击「安装」按需写入 ~/.pi/agent/skills"
		: "Not downloaded · Click Install to write into ~/.pi/agent/skills";
}

function isHiddenPackError(message: string): boolean {
	return /anthropic-office/i.test(message);
}

/** 将真实上游科研技能仓库（Nature Skills、K-Dense 等）转为与普通技能同级的列表项，彻底去掉顶部独立横幅。 */
export function useBuiltinSkillRepoItems(
	language: Language,
	onInstalled: () => void,
): { items: CapItem[]; error: string | null } {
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

	const items = useMemo<CapItem[]>(() => {
		const rawPacks = state?.packs && state.packs.length > 0 ? state.packs : defaultPacks();
		const busy = state?.phase === "checking" || state?.phase === "downloading";
		const isZh = language === "zh";
		return rawPacks
			.filter((pack) => !HIDDEN_PACK_IDS.has(pack.id))
			.map<CapItem>((pack) => {
				const installed = Boolean(pack.installedCommit);
				const hasPerPackFlag = state?.packs?.some((p) => typeof p.updateAvailable === "boolean");
				const updateAvailable = hasPerPackFlag
					? Boolean(pack.updateAvailable)
					: Boolean(pack.updateAvailable || state?.phase === "available");
				const repo =
					pack.repository ?? RESEARCH_SKILL_SOURCES.find((src) => src.id === pack.id)?.repository ?? pack.id;
				const repoUrl = `https://github.com/${repo}`;
				return {
					id: `builtin-repo:${pack.id}`,
					category: "skill",
					name: REPO_DISPLAY_NAMES[pack.id] ?? repo,
					type: isZh ? "内置源" : "Built-in source",
					description: packDescription(pack, state, language),
					assign: null,
					noStrip: "repo",
					warn: updateAvailable ? "skillsConnections.v2.repoUpdateAvailable" : undefined,
					address: repoUrl,
					repoUrl,
					scopeLabel: isZh ? "内置上游仓库" : "Built-in upstream repo",
					builtinPack: {
						id: pack.id,
						installed,
						updateAvailable,
						busy,
					},
				};
			});
	}, [state, language]);

	const error = state?.phase === "error" && !isHiddenPackError(state.message) ? state.message : null;
	return { items, error };
}

/** 同级内置上游仓库行的手动检查与安装/更新按钮（绝不自动联网）。 */
export function BuiltinPackButtons({ pack }: { pack: BuiltinPackMeta }) {
	const language = useI18nStore((s) => s.language);
	const isZh = language === "zh";
	const onCheck = () => {
		void useResearchSkillUpdateStore.getState().check().catch(reportFailure);
	};
	const onUpdate = () => {
		void useResearchSkillUpdateStore.getState().update().catch(reportFailure);
	};
	const primaryLabel = pack.installed ? (isZh ? "更新" : "Update") : isZh ? "安装" : "Install";
	return (
		<>
			<button type="button" className="v2-cap-btn is-small" disabled={pack.busy} onClick={onCheck}>
				{isZh ? "检查更新" : "Check updates"}
			</button>
			<button
				type="button"
				className={`v2-cap-btn is-small${!pack.installed || pack.updateAvailable ? " is-primary" : ""}`}
				disabled={pack.busy}
				onClick={onUpdate}
			>
				{primaryLabel}
			</button>
		</>
	);
}
