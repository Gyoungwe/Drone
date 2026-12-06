import { useState } from "react";
import { getPi } from "../../api";
import { useI18nStore, useT } from "../../i18n";
import { installUpdateWithGuard } from "../../lib/install-update-app";
import { useResearchSkillUpdateStore } from "../../stores/research-skill-update";
import { useUpdateStore } from "../../stores/update";
import { V2Button } from "../primitives";
import { askRestartConfirm } from "../product-confirms";
import { DeleteButton, type RowEnv } from "./CapabilityRow";
import { checkSkillRepo, reportFailure, updateSkillItem, updateSkillRepo } from "./skill-actions";
import type { SkillRepoGroup } from "./skill-repo-groups";

function resolveFirstPartyUpdateWork(
	updateState: ReturnType<typeof useUpdateStore.getState>["state"],
	repoUrl: string | undefined,
	onChanged: () => void,
): () => Promise<unknown> {
	const pi = getPi() as Partial<ReturnType<typeof getPi>>;
	const phase = updateState?.phase;
	if (phase === "downloaded") return () => installUpdateWithGuard(askRestartConfirm);
	if (phase === "available" && updateState && "manual" in updateState && updateState.manual && repoUrl) {
		return () => getPi().openResourceExternal(`${repoUrl}/releases`);
	}
	if (phase === "available" && typeof pi.downloadUpdate === "function") {
		return () => pi.downloadUpdate?.() ?? Promise.resolve();
	}
	if (typeof pi.checkForUpdates === "function") return () => pi.checkForUpdates?.() ?? Promise.resolve();
	return async () => onChanged();
}

function firstPartyUpdateLabel(
	updateState: ReturnType<typeof useUpdateStore.getState>["state"],
	busy: "check" | "update" | null,
	isZh: boolean,
): string {
	if (updateState?.phase === "downloading") {
		const pct = Math.round(updateState.percent);
		return isZh ? `更新中 ${pct}%` : `Updating ${pct}%`;
	}
	if (busy === "update") return isZh ? "更新中…" : "Updating…";
	return isZh ? "更新" : "Update";
}

function FirstPartyActions({ group, env }: { group: SkillRepoGroup; env: RowEnv }) {
	const isZh = useI18nStore((s) => s.language === "zh");
	const updateState = useUpdateStore((s) => s.state);
	const [busy, setBusy] = useState<"check" | "update" | null>(null);
	const phase = updateState?.phase;
	const disabled = busy !== null || phase === "checking" || phase === "downloading";
	const hasUpdate = phase === "available" || phase === "downloaded";

	const runCheck = () => {
		const pi = getPi() as Partial<ReturnType<typeof getPi>>;
		if (typeof pi.checkForUpdates !== "function") {
			env.onChanged();
			return;
		}
		setBusy("check");
		void pi
			.checkForUpdates()
			.catch(reportFailure)
			.finally(() => setBusy(null));
	};

	const runUpdate = () => {
		setBusy("update");
		const work = resolveFirstPartyUpdateWork(updateState, group.repoUrl, env.onChanged);
		void work()
			.catch(reportFailure)
			.finally(() => setBusy(null));
	};

	const checkLabel =
		busy === "check" || phase === "checking"
			? isZh
				? "检查中…"
				: "Checking…"
			: isZh
				? "检查更新"
				: "Check updates";

	return (
		<>
			<V2Button size="sm" disabled={disabled} onClick={runCheck}>
				{checkLabel}
			</V2Button>
			<V2Button
				size="sm"
				variant={hasUpdate ? "primary" : "secondary"}
				disabled={disabled}
				onClick={runUpdate}
			>
				{firstPartyUpdateLabel(updateState, busy, isZh)}
			</V2Button>
		</>
	);
}

function BuiltinPackActions({ group }: { group: SkillRepoGroup }) {
	const isZh = useI18nStore((s) => s.language === "zh");
	const [localBusy, setLocalBusy] = useState<"check" | "update" | null>(null);
	const pack = group.builtinPack;
	const installed = Boolean(pack?.installed || group.skills.length > 0);
	const updateAvailable = Boolean(pack?.updateAvailable);
	const busy = Boolean(pack?.busy) || localBusy !== null;

	const run = (mode: "check" | "update", work: () => Promise<unknown>) => {
		if (busy) return;
		setLocalBusy(mode);
		void work()
			.catch(reportFailure)
			.finally(() => setLocalBusy(null));
	};

	return (
		<>
			<V2Button
				size="sm"
				disabled={busy}
				onClick={() => run("check", () => useResearchSkillUpdateStore.getState().check())}
			>
				{localBusy === "check" ? (isZh ? "检查中…" : "Checking…") : isZh ? "检查更新" : "Check updates"}
			</V2Button>
			<V2Button
				size="sm"
				variant={!installed || updateAvailable ? "primary" : "secondary"}
				disabled={busy}
				onClick={() => run("update", () => useResearchSkillUpdateStore.getState().update())}
			>
				{localBusy === "update"
					? isZh
						? "更新中…"
						: "Updating…"
					: installed
						? isZh
							? "更新"
							: "Update"
						: isZh
							? "安装"
							: "Install"}
			</V2Button>
		</>
	);
}

function CustomRepoActions({ group, env }: { group: SkillRepoGroup; env: RowEnv }) {
	const t = useT();
	const [busy, setBusy] = useState<"check" | "update" | null>(null);
	const repoItem = group.customRepoItem;
	const repoId = repoItem?.repoId;
	if (!repoItem || !repoId) return null;

	const run = (mode: "check" | "update", work: () => Promise<void>) => {
		setBusy(mode);
		void work()
			.then(env.onChanged)
			.catch(reportFailure)
			.finally(() => setBusy(null));
	};

	return (
		<>
			<V2Button
				size="sm"
				disabled={busy !== null}
				onClick={() => run("check", () => checkSkillRepo(repoId, repoItem.name))}
			>
				{busy === "check" ? t("skillsConnections.v2.repoChecking") : t("skillsConnections.v2.repoCheck")}
			</V2Button>
			<V2Button
				size="sm"
				variant={repoItem.repoUpdateAvailable ? "primary" : "secondary"}
				disabled={busy !== null}
				onClick={() => run("update", () => updateSkillRepo(repoId, repoItem.name))}
			>
				{busy === "update" ? t("skillsConnections.v2.repoUpdating") : t("skillsConnections.v2.repoUpdate")}
			</V2Button>
			<DeleteButton item={repoItem} env={env} compact />
		</>
	);
}

function GithubRepoActions({ group, env }: { group: SkillRepoGroup; env: RowEnv }) {
	const isZh = useI18nStore((s) => s.language === "zh");
	const [busy, setBusy] = useState(false);
	const updatable = group.skills.filter((s) => Boolean(s.skillUpdate));

	const runUpdate = () => {
		if (updatable.length === 0) {
			env.onChanged();
			return;
		}
		setBusy(true);
		void (async () => {
			try {
				for (const skill of updatable) {
					await updateSkillItem(skill);
				}
			} finally {
				env.onChanged();
			}
		})()
			.catch(reportFailure)
			.finally(() => setBusy(false));
	};

	return (
		<>
			<V2Button size="sm" disabled={busy} onClick={() => env.onChanged()}>
				{isZh ? "检查更新" : "Check updates"}
			</V2Button>
			<V2Button size="sm" disabled={busy || updatable.length === 0} onClick={runUpdate}>
				{busy ? (isZh ? "更新中…" : "Updating…") : isZh ? "更新" : "Update"}
			</V2Button>
		</>
	);
}

/** 所有来源仓库一级标题共用的右侧更新/安装操作排版。 */
export function RepoGroupActions({ group, env }: { group: SkillRepoGroup; env: RowEnv }) {
	const isZh = useI18nStore((s) => s.language === "zh");
	if (group.kind === "first-party") return <FirstPartyActions group={group} env={env} />;
	if (group.kind === "builtin-pack") return <BuiltinPackActions group={group} />;
	if (group.kind === "custom-repo") return <CustomRepoActions group={group} env={env} />;
	if (group.kind === "github-repo") return <GithubRepoActions group={group} env={env} />;
	return <span className="v2-repo-local-note">{isZh ? "本地目录" : "Local directory"}</span>;
}
