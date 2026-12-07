import type { KnowledgeSkeletonResult } from "@drone/shared";
import { type CSSProperties, useId, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { stripIpcErrorPrefix } from "../../lib/format";
import { pushToast } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { startBotSession } from "../bot-session";
import { PopoverCard, V2Button } from "../primitives";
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

function MoreToolsPopover(props: {
	popoverId: string;
	open: boolean;
	busy: boolean;
	onOpenChange: (open: boolean) => void;
	onToggle: () => void;
	onInitSkeleton: () => void;
	onOpenDir: () => void;
	onOpenSync: () => void;
}) {
	const t = useT();
	return (
		<>
			<V2Button
				size="sm"
				variant="ghost"
				aria-expanded={props.open}
				aria-controls={props.popoverId}
				style={{ anchorName: "--v2-kn-cap-more" } as CSSProperties}
				onClick={props.onToggle}
				data-testid="v2-kn-cap-more"
			>
				{t("memoryPage.v2.capabilities.more")} ⋯
			</V2Button>
			<PopoverCard
				id={props.popoverId}
				anchorName="--v2-kn-cap-more"
				placement="bottom-start"
				open={props.open}
				onOpenChange={props.onOpenChange}
				ariaLabel={t("memoryPage.v2.capabilities.moreLabel")}
				className="v2-kn-cap-menu"
				testId="v2-kn-cap-more-menu"
			>
				<V2Button
					size="sm"
					variant="ghost"
					disabled={props.busy}
					onClick={props.onInitSkeleton}
					data-testid="v2-kn-cap-skeleton"
				>
					{t("memoryPage.v2.capabilities.skeleton")}
				</V2Button>
				<V2Button
					size="sm"
					variant="ghost"
					disabled={props.busy}
					onClick={props.onOpenDir}
					data-testid="v2-kn-cap-open-dir"
				>
					{t("memoryPage.v2.capabilities.openDir")}
				</V2Button>
				<V2Button size="sm" variant="ghost" onClick={props.onOpenSync} data-testid="v2-kn-cap-sync">
					{t("memoryPage.v2.capabilities.sync")}
				</V2Button>
			</PopoverCard>
		</>
	);
}

/** 已绑定知识库的紧凑工具条：去重主按钮，常用工具轻量化展示，低频工具收纳至「更多 ⋯」浮层。 */
export function KnowledgeCapabilitiesStrip({ view }: { view: KnView }) {
	const t = useT();
	const popoverId = useId();
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const [moreOpen, setMoreOpen] = useState(false);
	if (view.vault.kind !== "ready" || view.nav.layer === "memory") return null;

	const runBusy = async (key: string, fn: () => Promise<unknown>, reportError = true) => {
		setBusyKey(key);
		setMoreOpen(false);
		try {
			await fn();
		} catch (e) {
			if (reportError) pushToast("error", "memoryPage.v2.vaultUi.openDirFailed", errMsg(e));
		} finally {
			setBusyKey(null);
		}
	};

	const handleOpenSync = () => {
		setMoreOpen(false);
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
			<V2Button
				size="sm"
				variant="ghost"
				disabled={busyKey !== null}
				onClick={() => void runBusy("ant", () => startBotSession("knowledge", view.memory.cwd), false)}
				data-testid="v2-kn-cap-ant"
			>
				{t("memoryPage.v2.capabilities.ant")}
			</V2Button>
			<V2Button
				size="sm"
				variant="ghost"
				title={t("memoryPage.v2.capabilities.deepTidyHint")}
				onClick={() => view.setVaultModal("deep-tidy")}
				data-testid="v2-kn-cap-deep-tidy"
			>
				{t("memoryPage.v2.capabilities.deepTidy")}
			</V2Button>
			<MoreToolsPopover
				popoverId={popoverId}
				open={moreOpen}
				busy={busyKey !== null}
				onOpenChange={setMoreOpen}
				onToggle={() => setMoreOpen((open) => !open)}
				onInitSkeleton={() => void runBusy("skeleton", () => runInitSkeleton(view, t))}
				onOpenDir={() => void runBusy("dir", () => runOpenVaultDir(view, t))}
				onOpenSync={handleOpenSync}
			/>
		</nav>
	);
}
