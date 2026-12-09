import {
	type BuiltinResearchSkillSource,
	RESEARCH_SKILL_SOURCES,
	type ResearchSkillUpdatePack,
	type ResearchSkillUpdateState,
} from "@drone/shared";
import { useEffect, useMemo, useRef } from "react";
import type { Language } from "../../i18n";
import { useI18nStore } from "../../i18n";
import { useResearchSkillUpdateStore } from "../../stores/research-skill-update";
import { V2Button } from "../primitives";
import type { CapItem } from "./capability-items";
import { reportFailure } from "./skill-actions";

/** 过滤因许可证原因清空的 anthropic-office，只展示真实有效的上游科研技能仓库。 */
const HIDDEN_PACK_IDS = new Set(["anthropic-office"]);

const REPO_DISPLAY_NAMES: Readonly<Record<string, string>> = {
	nature: "Nature Skills",
};

export interface BuiltinPackMeta {
	id: BuiltinResearchSkillSource;
	installed: boolean;
	updateAvailable: boolean;
	busy: boolean;
	busyPhase?: "checking" | "downloading";
	percent?: number;
}

function isPackActive(packId: BuiltinResearchSkillSource, state: ResearchSkillUpdateState | null): boolean {
	if (!state || (state.phase !== "checking" && state.phase !== "downloading")) return false;
	return !state.activePackId || state.activePackId === packId;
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
	if (state?.phase === "checking" && isPackActive(pack.id, state)) {
		return isZh ? "正在检查上游仓库更新…" : "Checking upstream repository…";
	}
	if (state?.phase === "downloading" && isPackActive(pack.id, state)) {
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

function packInstallSignature(packs: readonly ResearchSkillUpdatePack[] | undefined): string {
	if (!packs || packs.length === 0) return "";
	return packs
		.map((pack) => `${pack.id}:${pack.installedCommit ?? ""}:${pack.skillCount ?? 0}`)
		.sort()
		.join("|");
}

function packToCapItem(
	pack: ResearchSkillUpdatePack,
	state: ResearchSkillUpdateState | null,
	language: Language,
): CapItem {
	const isZh = language === "zh";
	const installed = Boolean(pack.installedCommit);
	const hasPerPackFlag = state?.packs?.some((p) => typeof p.updateAvailable === "boolean");
	const updateAvailable = hasPerPackFlag
		? Boolean(pack.updateAvailable)
		: Boolean(pack.updateAvailable || state?.phase === "available");
	const active = isPackActive(pack.id, state);
	const busyPhase =
		active && (state?.phase === "checking" || state?.phase === "downloading") ? state.phase : undefined;
	const percent = active && state?.phase === "downloading" ? state.percent : undefined;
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
			busy: active,
			...(busyPhase ? { busyPhase } : {}),
			...(percent !== undefined ? { percent } : {}),
		},
	};
}

/** 将真实上游科研技能仓库（Nature Skills、K-Dense 等）转为与普通技能同级的列表项，彻底去掉顶部独立横幅。 */
export function useBuiltinSkillRepoItems(
	language: Language,
	onInstalled: () => void,
): { items: CapItem[]; error: string | null } {
	const state = useResearchSkillUpdateStore((s) => s.state);
	const prevPhase = useRef<ResearchSkillUpdateState["phase"] | null>(null);
	const prevPackSig = useRef<string | null>(null);
	const prevError = useRef<string | null>(null);
	const onInstalledRef = useRef(onInstalled);
	onInstalledRef.current = onInstalled;

	useEffect(() => {
		void useResearchSkillUpdateStore
			.getState()
			.loadStatus()
			.catch(() => undefined);
	}, []);

	useEffect(() => {
		const nextPackSig = packInstallSignature(state?.packs);
		const becameReady = state?.phase === "ready" && prevPhase.current !== "ready";
		const packsChanged =
			prevPackSig.current !== null && nextPackSig !== "" && nextPackSig !== prevPackSig.current;
		if (becameReady || packsChanged) onInstalledRef.current();
		if (state?.phase === "error" && state.message && prevError.current !== state.message) {
			reportFailure(state.message);
			prevError.current = state.message;
		} else if (state?.phase !== "error") {
			prevError.current = null;
		}
		prevPhase.current = state?.phase ?? null;
		if (nextPackSig !== "") prevPackSig.current = nextPackSig;
	}, [state]);

	const items = useMemo<CapItem[]>(() => {
		const rawPacks = state?.packs && state.packs.length > 0 ? state.packs : defaultPacks();
		return rawPacks
			.filter((pack) => !HIDDEN_PACK_IDS.has(pack.id))
			.map((pack) => packToCapItem(pack, state, language));
	}, [state, language]);

	const error = state?.phase === "error" ? state.message : null;
	return { items, error };
}

/** 同级内置上游仓库行的手动检查与安装/更新按钮（绝不自动联网）。 */
export function BuiltinPackButtons({ pack }: { pack: BuiltinPackMeta }) {
	const language = useI18nStore((s) => s.language);
	const isZh = language === "zh";
	const onCheck = () => {
		void useResearchSkillUpdateStore.getState().check(pack.id).catch(reportFailure);
	};
	const onUpdate = () => {
		void useResearchSkillUpdateStore.getState().update(pack.id).catch(reportFailure);
	};
	const checkLabel =
		pack.busyPhase === "checking" ? (isZh ? "检查中…" : "Checking…") : isZh ? "检查更新" : "Check updates";
	const primaryLabel =
		pack.busyPhase === "downloading"
			? isZh
				? `更新中 ${pack.percent ?? 0}%`
				: `Updating ${pack.percent ?? 0}%`
			: pack.installed
				? isZh
					? "更新"
					: "Update"
				: isZh
					? "安装"
					: "Install";
	return (
		<>
			<V2Button size="sm" disabled={pack.busy} onClick={onCheck}>
				{checkLabel}
			</V2Button>
			<V2Button
				size="sm"
				variant={!pack.installed || pack.updateAvailable ? "primary" : "secondary"}
				disabled={pack.busy}
				onClick={onUpdate}
			>
				{primaryLabel}
			</V2Button>
		</>
	);
}
