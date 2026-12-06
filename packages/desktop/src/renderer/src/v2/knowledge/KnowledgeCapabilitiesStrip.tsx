import type { KnowledgeSkeletonResult } from "@drone/shared";
import { useState } from "react";
import { getPi } from "../../api";
import { useI18nStore, useT } from "../../i18n";
import { stripIpcErrorPrefix } from "../../lib/format";
import { pushToast } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { startBotSession } from "../bot-session";
import { CountBadge, V2Button } from "../primitives";
import type { KnView } from "./use-kn-view";

const errMsg = (e: unknown) => stripIpcErrorPrefix(e instanceof Error ? e.message : String(e));

async function runInitSkeleton(view: KnView, t: ReturnType<typeof useT>): Promise<void> {
	const vaultRoot = await view.actions.resolveVaultRoot();
	if (!vaultRoot) {
		view.setVaultModal("bind");
		return;
	}
	const cwd = view.memory.cwd;
	const res = (await getPi().knowledgeAct({
		action: "initSkeleton",
		input: { vaultRoot, dryRun: false },
		...(cwd ? { cwd } : {}),
	})) as KnowledgeSkeletonResult;
	pushToast(
		"info",
		"memoryPage.v2.vaultUi.skeletonDoneToast",
		t("memoryPage.v2.vaultUi.skeletonDoneDetail", {
			created: res?.createdCount ?? 0,
			kept: res?.keptCount ?? 0,
		}),
	);
	view.refreshVault();
}

async function runOpenVaultDir(view: KnView, t: ReturnType<typeof useT>): Promise<void> {
	const vaultRoot = await view.actions.resolveVaultRoot();
	if (!vaultRoot) throw new Error(t("memoryPage.v2.reader.openExternalUnbound"));
	await getPi().fileAction("openDefault", vaultRoot, vaultRoot, null);
}

/** 已绑定知识库的紧凑能力入口条：体检与整理审核、补齐导航骨架、蚂蚁概念抽取、打开目录、WebDAV 同步与策略。 */
export function KnowledgeCapabilitiesStrip({ view }: { view: KnView }) {
	const t = useT();
	const isEn = useI18nStore((s) => s.language === "en");
	const [busyKey, setBusyKey] = useState<string | null>(null);
	if (view.vault.kind !== "ready" || view.nav.layer === "memory") return null;

	const runBusy = async (key: string, fn: () => Promise<unknown>, reportError = true) => {
		setBusyKey(key);
		try {
			await fn();
		} catch (e) {
			if (reportError) pushToast("error", "memoryPage.v2.vaultUi.openDirFailed", errMsg(e));
		} finally {
			setBusyKey(null);
		}
	};

	const handleInitSkeleton = () => runBusy("skeleton", () => runInitSkeleton(view, t));
	const handleAntBot = () => runBusy("ant", () => startBotSession("knowledge", view.memory.cwd), false);
	const handleOpenDir = () => runBusy("dir", () => runOpenVaultDir(view, t));
	const handleOpenSync = () => {
		const ui = useUiStore.getState();
		ui.setCapabilityDrawer("knowledge");
		ui.setView("skills");
	};

	return (
		<nav
			className="v2-kn-cap-bar"
			aria-label={t("memoryPage.v2.capabilities.barLabel")}
			data-testid="v2-kn-capabilities-bar"
		>
			<V2Button size="sm" onClick={() => view.openTidy()} data-testid="v2-kn-cap-tidy">
				<span>{t("memoryPage.v2.capabilities.tidy")}</span>
				{view.pendingBadgeCount > 0 && <CountBadge count={view.pendingBadgeCount} />}
			</V2Button>
			<V2Button
				size="sm"
				disabled={busyKey !== null}
				onClick={() => void handleInitSkeleton()}
				data-testid="v2-kn-cap-skeleton"
			>
				{t("memoryPage.v2.capabilities.skeleton")}
			</V2Button>
			<V2Button
				size="sm"
				disabled={busyKey !== null}
				onClick={() => void handleAntBot()}
				data-testid="v2-kn-cap-ant"
			>
				{t("memoryPage.v2.capabilities.ant")}
			</V2Button>
			<V2Button
				size="sm"
				disabled={busyKey !== null}
				onClick={() => void handleOpenDir()}
				data-testid="v2-kn-cap-open-dir"
			>
				{t("memoryPage.v2.capabilities.openDir")}
			</V2Button>
			<V2Button size="sm" onClick={handleOpenSync} data-testid="v2-kn-cap-sync">
				{t("memoryPage.v2.capabilities.sync")}
			</V2Button>
			<V2Button
				size="sm"
				title={isEn ? "Deep-read & consolidate notes · Jev clustering" : "精读全文归并重组 · 支持 Jev 聚类"}
				onClick={() => view.setVaultModal("deep-tidy")}
				data-testid="v2-kn-cap-deep-tidy"
			>
				{isEn ? "Deep Content Tidy" : "深度内容整理"}
			</V2Button>
		</nav>
	);
}
