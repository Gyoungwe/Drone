import { useState } from "react";
import { getPi } from "../../api";
import { useI18nStore, useT } from "../../i18n";
import { installUpdateWithGuard } from "../../lib/install-update-app";
import { useResearchSkillUpdateStore } from "../../stores/research-skill-update";
import { useUpdateStore } from "../../stores/update";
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
			<button type="button" className="v2-cap-btn is-small" disabled={disabled} onClick={runCheck}>
				{checkLabel}
			</button>
			<button
				type="button"
				className={`v2-cap-btn is-small${hasUpdate ? " is-primary" : ""}`}
				disabled={disabled}
				onClick={runUpdate}
			>
				{firstPartyUpdateLabel(updateState, busy, isZh)}
			</button>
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
			<button
				type="button"
				className="v2-cap-btn is-small"
				disabled={busy}
				onClick={() => run("check", () => useResearchSkillUpdateStore.getState().check())}
			>
				{localBusy === "check" ? (isZh ? "检查中…" : "Checking…") : isZh ? "检查更新" : "Check updates"}
			</button>
			<button
				type="button"
				className={`v2-cap-btn is-small${!installed || updateAvailable ? " is-primary" : ""}`}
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
			</button>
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
			<button
				type="button"
				className="v2-cap-btn is-small"
				disabled={busy !== null}
				onClick={() => run("check", () => checkSkillRepo(repoId, repoItem.name))}
			>
				{busy === "check" ? t("skillsConnections.v2.repoChecking") : t("skillsConnections.v2.repoCheck")}
			</button>
			<button
				type="button"
				className={`v2-cap-btn is-small${repoItem.repoUpdateAvailable ? " is-primary" : ""}`}
				disabled={busy !== null}
				onClick={() => run("update", () => updateSkillRepo(repoId, repoItem.name))}
			>
				{busy === "update" ? t("skillsConnections.v2.repoUpdating") : t("skillsConnections.v2.repoUpdate")}
			</button>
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
			<button type="button" className="v2-cap-btn is-small" disabled={busy} onClick={() => env.onChanged()}>
				{isZh ? "检查更新" : "Check updates"}
			</button>
			<button
				type="button"
				className="v2-cap-btn is-small"
				disabled={busy || updatable.length === 0}
				onClick={runUpdate}
			>
				{busy ? (isZh ? "更新中…" : "Updating…") : isZh ? "更新" : "Update"}
			</button>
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
