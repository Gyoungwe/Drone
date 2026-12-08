import type {
	DecisionModelConnectionResult,
	DecisionModelEngine,
	DecisionModelSettings,
	LocalLayaInstallProgress,
	LocalLayaInstallStage,
	LocalLayaStatusView,
} from "@drone/shared";
import type { Dispatch, SetStateAction } from "react";
import { getPi } from "../../api";
import type { useT } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { askConfirm } from "../confirm-store";
import { type ChipTone, InlineBanner, MetaTag, Segmented, StatusChip, V2Button } from "../primitives";
import { ConnectionBanner } from "./DecisionModelFields";
import { countActiveDecisionPoints, DECISION_POINT_TOTAL, decisionStatusMeta } from "./decision-model-form";
import { SettingRow } from "./parts";
import "./local-laya.css";

type T = ReturnType<typeof useT>;
const DM = "settings.v2.modelPicker.decisionModel" as const;

export const DEFAULT_LOCAL_LAYA_STATUS: LocalLayaStatusView = {
	installed: false,
	runtimeReady: false,
	platformSupported: true,
	modelId: null,
	modelSource: null,
	modelDir: null,
	diskBytes: 0,
	state: "not-installed",
};

const STAGE_KEY: Record<LocalLayaInstallStage, string> = {
	checking: "localStageChecking",
	"downloading-runtime": "localStageDownloadingRuntime",
	"downloading-model": "localStageDownloadingModel",
	verifying: "localStageVerifying",
	extracting: "localStageExtracting",
	ready: "localStageReady",
};

export const bytesToMb = (b: number): number => Math.max(0, Math.round(b / (1024 * 1024)));
export const localStageLabel = (stage: LocalLayaInstallStage, t: T): string =>
	t(`${DM}.${STAGE_KEY[stage]}` as `${typeof DM}.localStageChecking`);

function progStats(p: LocalLayaInstallProgress) {
	const pct =
		p.totalBytes > 0 ? Math.min(100, Math.max(0, Math.round((p.downloadedBytes / p.totalBytes) * 100))) : 0;
	return { downloaded: bytesToMb(p.downloadedBytes), total: bytesToMb(p.totalBytes), pct };
}

export function localLayaStatusMeta(
	status: LocalLayaStatusView | undefined,
	t: T,
): { tone: ChipTone; label: string } {
	const s = status ?? DEFAULT_LOCAL_LAYA_STATUS;
	if (s.state === "installing") {
		const p = s.progress;
		const label =
			p && p.totalBytes > 0
				? t(`${DM}.localStatusInstalling`, progStats(p))
				: t(`${DM}.localStatusInstallingIndeterminate`, {
						stage: localStageLabel(p?.stage ?? "checking", t),
					});
		return { tone: "working", label };
	}
	if (s.state === "running") return { tone: "ok", label: t(`${DM}.localStatusRunning`) };
	if (s.state === "ready-idle") return { tone: "ok", label: t(`${DM}.localStatusReadyIdle`) };
	if (s.state === "error") return { tone: "err", label: t(`${DM}.localStatusError`) };
	if (!s.platformSupported) return { tone: "warn", label: t(`${DM}.localStatusUnsupported`) };
	return { tone: "idle", label: t(`${DM}.localStatusNotInstalled`) };
}

/** 顶部总览行状态标签：本地引擎与云端引擎统一出口 */
export function resolveDecisionStatusMeta(
	settings: DecisionModelSettings,
	t: T,
): { tone: ChipTone; label: string } {
	if (settings.engine !== "laya-local") return decisionStatusMeta(settings, t);
	const local = settings.localLaya ?? DEFAULT_LOCAL_LAYA_STATUS;
	if (local.state === "installing" || local.state === "error" || !local.platformSupported) {
		return localLayaStatusMeta(local, t);
	}
	if (!local.installed)
		return { tone: settings.enabled ? "warn" : "idle", label: t(`${DM}.localHeaderNotInstalled`) };
	if (!settings.enabled) return { tone: "idle", label: t(`${DM}.statusOff`) };
	const active = countActiveDecisionPoints(settings.points);
	return {
		tone: active > 0 ? "ok" : "warn",
		label: t(`${DM}.localHeaderEnabled`, { active, total: DECISION_POINT_TOTAL }),
	};
}

export function DecisionEngineSwitchRow(p: {
	engine: DecisionModelEngine;
	disabled?: boolean;
	onChange: (e: DecisionModelEngine) => void;
	t: T;
}) {
	const title = p.t(`${DM}.engineTitle`);
	const opts = [
		{ value: "laya-local" as const, label: p.t(`${DM}.engineLocal`) },
		{ value: "typesafe-cloud" as const, label: p.t(`${DM}.engineCloud`) },
	];
	return (
		<SettingRow
			title={title}
			testId="v2-dm-engine-row"
			control={
				<Segmented<DecisionModelEngine>
					size="sm"
					label={title}
					value={p.engine}
					disabled={p.disabled}
					options={opts}
					onChange={p.onChange}
				/>
			}
		/>
	);
}

export interface LocalLayaFieldsProps {
	status: LocalLayaStatusView | undefined;
	resolvedModel?: string;
	busy: boolean;
	installing?: boolean;
	testing: boolean;
	testResult: DecisionModelConnectionResult | null;
	setSettings: Dispatch<SetStateAction<DecisionModelSettings>>;
	runBusy: (task: () => Promise<void>) => void;
	runInstall?: (task: () => Promise<void>) => void;
	onTest: () => void;
	t: T;
}

function useLocalLayaActions(
	p: Pick<
		LocalLayaFieldsProps,
		"busy" | "installing" | "testing" | "setSettings" | "runBusy" | "runInstall" | "t"
	>,
) {
	const { t, setSettings, runBusy } = p;
	const runInstallTask = p.runInstall ?? runBusy;
	const sync = (localLaya: LocalLayaStatusView, syncDir = false) =>
		setSettings((prev) => ({
			...prev,
			localLaya,
			...(syncDir ? { localModelDir: localLaya.modelDir } : {}),
		}));
	const onInstall = () =>
		runInstallTask(async () => {
			const res = await getPi().installLocalLayaModel();
			sync(res);
			if (res.installed) pushToast("info", `${DM}.localInstalledToast`);
		});
	const onCancel = () => {
		void getPi()
			.cancelLocalLayaInstall()
			.then(() => pushToast("info", `${DM}.localInstallCanceledToast`))
			.catch((e) => pushToast("error", "contextMenu.failed", e instanceof Error ? e.message : String(e)));
	};
	const onImport = () =>
		runBusy(async () => {
			const res = await getPi().importLocalLayaModel();
			sync(res, true);
			if (res.installed) pushToast("info", `${DM}.localImportedToast`);
		});
	const onUninstall = () => {
		if (p.busy || p.testing) return;
		void askConfirm({
			title: t(`${DM}.localUninstallTitle`),
			body: t(`${DM}.localUninstallBody`),
			confirmLabel: t(`${DM}.localUninstallBtn`),
			danger: true,
		}).then(
			(ok) =>
				ok &&
				runBusy(async () => {
					sync(await getPi().uninstallLocalLayaModel(), true);
					pushToast("info", `${DM}.localUninstalledToast`);
				}),
		);
	};
	return { onInstall, onCancel, onImport, onUninstall };
}

function renderInstalling(prog: LocalLayaInstallProgress | undefined, onCancel: () => void, t: T) {
	const stage = localStageLabel(prog?.stage ?? "checking", t);
	const det = Boolean(prog && prog.totalBytes > 0);
	const detail =
		det && prog
			? t(`${DM}.localProgressDetail`, { stage, ...progStats(prog) })
			: t(`${DM}.localProgressStageOnly`, { stage });
	return (
		<>
			<div className="v2-laya-progress-wrap" data-testid="v2-dm-local-progress">
				<div className="v2-laya-progress-meta" role="status" aria-live="polite">
					{detail}
				</div>
				<progress
					className="v2-laya-progress"
					aria-label={t(`${DM}.localProgressLabel`)}
					max={det && prog ? prog.totalBytes : undefined}
					value={det && prog ? prog.downloadedBytes : undefined}
				/>
			</div>
			<div className="v2-laya-actions">
				<V2Button variant="secondary" size="sm" data-testid="v2-dm-local-cancel" onClick={onCancel}>
					{t(`${DM}.localCancelBtn`)}
				</V2Button>
			</div>
		</>
	);
}

function renderInstalled(
	s: LocalLayaStatusView,
	p: LocalLayaFieldsProps,
	a: ReturnType<typeof useLocalLayaActions>,
) {
	const { t } = p;
	const disabled = p.busy || p.testing;
	const src =
		s.modelSource === "custom-local"
			? (`${DM}.localSourceCustom` as const)
			: (`${DM}.localSourceBuiltin` as const);
	const btns = [
		{ id: "v2-dm-local-test", v: "secondary" as const, l: t(`${DM}.localTestBtn`), fn: p.onTest },
		{ id: "v2-dm-local-import", v: "secondary" as const, l: t(`${DM}.localImportBtn`), fn: a.onImport },
		{
			id: "v2-dm-local-uninstall",
			v: "destructive" as const,
			l: t(`${DM}.localUninstallBtn`),
			fn: a.onUninstall,
		},
	];
	return (
		<>
			<div className="v2-laya-meta" data-testid="v2-dm-local-meta">
				<MetaTag>{t(src)}</MetaTag>
				{s.diskBytes > 0 && <MetaTag>{t(`${DM}.localDiskSize`, { size: bytesToMb(s.diskBytes) })}</MetaTag>}
				{s.modelDir && (
					<span className="v2-laya-dir" title={s.modelDir} data-testid="v2-dm-local-dir">
						{s.modelDir}
					</span>
				)}
			</div>
			<div className="v2-laya-actions">
				{btns.map((b) => (
					<V2Button key={b.id} variant={b.v} size="sm" data-testid={b.id} disabled={disabled} onClick={b.fn}>
						{b.l}
					</V2Button>
				))}
			</div>
			<ConnectionBanner
				testing={p.testing}
				result={p.testResult}
				resolvedModel={s.modelId ?? p.resolvedModel}
				t={t}
			/>
		</>
	);
}

/** 本地 Laya 决策模型状态、一键安装进度、导入与卸载配置区（全复用 v2/primitives） */
export function LocalLayaFields(p: LocalLayaFieldsProps) {
	const { t } = p;
	const s = p.status ?? DEFAULT_LOCAL_LAYA_STATUS;
	const chip = localLayaStatusMeta(s, t);
	const installing = s.state === "installing";
	const actionBusy = p.busy || Boolean(p.installing) || installing;
	const showBanner = s.state === "error" || !s.platformSupported || (!s.installed && !installing);
	const a = useLocalLayaActions(p);
	const tone = s.state === "error" ? "err" : !s.platformSupported ? "warn" : "info";
	const copy =
		s.state === "error"
			? s.error || t(`${DM}.localErrorFallback`)
			: !s.platformSupported
				? t(`${DM}.localUnsupportedBanner`)
				: t(`${DM}.localInfoBanner`);
	return (
		<SettingRow title={t(`${DM}.localTitle`)} testId="v2-dm-local-row">
			<div className="v2-laya-status-row" data-testid="v2-dm-local-status">
				<StatusChip tone={chip.tone}>{chip.label}</StatusChip>
			</div>
			{installing ? (
				renderInstalling(s.progress, a.onCancel, t)
			) : s.installed ? (
				renderInstalled(s, p, a)
			) : (
				<div className="v2-laya-actions">
					<V2Button
						variant="primary"
						size="sm"
						data-testid="v2-dm-local-install"
						disabled={actionBusy || !s.platformSupported}
						onClick={a.onInstall}
					>
						{t(`${DM}.localInstallBtn`)}
					</V2Button>
					<V2Button
						variant="secondary"
						size="sm"
						data-testid="v2-dm-local-import"
						disabled={actionBusy}
						onClick={a.onImport}
					>
						{t(`${DM}.localImportBtn`)}
					</V2Button>
				</div>
			)}
			{showBanner && (
				<InlineBanner className="v2-laya-banner" testId="v2-dm-local-banner" tone={tone}>
					{copy}
				</InlineBanner>
			)}
		</SettingRow>
	);
}
