import {
	type AntigravityUpdateResult,
	type AppInfo,
	type DesktopPrefs,
	normalizeDesktopPrefs,
	type RuntimeEnvironmentStatus,
} from "@drone/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { WordmarkLockup } from "../../components/ui/WordmarkLockup";
import { useT } from "../../i18n";
import { useDesktopPrefsStore } from "../../stores/desktop-prefs";
import { pushToast } from "../../stores/toasts";
import { useUpdateStore } from "../../stores/update";
import { MetaTag, StatusChip, Switch, V2Button } from "../primitives";
import { updateAction } from "../update-action";
import { AboutHorizonVignette } from "./AboutHorizonVignette";
import { GroupLabel, Rows, SettingRow, StreamBar } from "./parts";

function isTrustedDownloadUrl(raw: string | undefined): raw is string {
	if (!raw) return false;
	try {
		const parsed = new URL(raw);
		return parsed.protocol === "https:" && parsed.hostname === "antigravity.google";
	} catch {
		return false;
	}
}

/** 版本行：双版本展示（运行核心 + 不可变壳体）与更新状态机（检查 → 下载/预置 → 重启启用） */
function VersionRow({ info, autoRestart }: { info: AppInfo | null; autoRestart: boolean }) {
	const t = useT();
	const state = useUpdateStore((s) => s.state);
	const item = updateAction(state, info, t);
	const busy = state?.phase === "checking" || state?.phase === "downloading";
	const sourceLabel =
		info?.coreSource === "hot-slot"
			? t("settings.v2.about.coreSourceHotSlot")
			: t("settings.v2.about.coreSourceBuiltin");
	const versionText = info
		? t("settings.v2.about.versionLine", {
				version: info.version,
				source: sourceLabel,
				shell: info.shellVersion ?? info.version,
				electron: info.electron,
				platform: info.platform,
				arch: info.arch,
			})
		: "…";
	const coreReadyHint =
		state?.phase === "downloaded" && state.kind === "core"
			? t(autoRestart ? "settings.v2.about.coreReadyAutoHint" : "settings.v2.about.coreReadyManualHint", {
					version: state.version,
				})
			: null;

	return (
		<SettingRow
			testId="v2-about-version"
			title={t("settings.v2.about.version")}
			hint={
				<span className="v2-set-mono block break-words" title={info ? versionText : undefined}>
					{versionText}
				</span>
			}
			control={
				<V2Button variant="primary" size="sm" disabled={item.disabled} onClick={item.onSelect}>
					{item.label}
				</V2Button>
			}
		>
			{coreReadyHint && (
				<p
					className="v2-set-row-hint"
					role="status"
					aria-live="polite"
					data-testid="v2-about-core-ready-hint"
				>
					{coreReadyHint}
				</p>
			)}
			<StreamBar active={busy} />
		</SettingRow>
	);
}

/** 核心更新空闲自动重启开关行 */
function AutoRestartCoreUpdateRow({
	checked,
	onChange,
}: {
	checked: boolean;
	onChange: (next: boolean) => void;
}) {
	const t = useT();
	return (
		<SettingRow
			testId="v2-about-auto-restart-core"
			title={t("settings.v2.about.autoRestartCoreUpdate")}
			hint={t("settings.v2.about.autoRestartCoreUpdateHint")}
			control={
				<Switch
					checked={checked}
					aria-label={t("settings.v2.about.autoRestartCoreUpdate")}
					onCheckedChange={onChange}
				/>
			}
		/>
	);
}

const HOMEBREW_UPGRADE_CMD = "brew tap Gyoungwe/drone && brew upgrade --cask drone";

/** macOS Homebrew Cask 一键升级指引行（零成本开源分发渠道） */
function HomebrewUpgradeRow() {
	const t = useT();
	const [copied, setCopied] = useState(false);

	const handleCopy = useCallback(async () => {
		try {
			await navigator.clipboard.writeText(HOMEBREW_UPGRADE_CMD);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1800);
		} catch {
			setCopied(false);
		}
	}, []);

	return (
		<SettingRow
			testId="v2-about-homebrew"
			title={t("settings.v2.about.homebrew")}
			hint={
				<code className="v2-set-mono block break-all" title={HOMEBREW_UPGRADE_CMD}>
					{HOMEBREW_UPGRADE_CMD}
				</code>
			}
			control={
				<V2Button size="sm" onClick={() => void handleCopy()}>
					{copied ? t("settings.v2.about.homebrewCopied") : t("settings.v2.about.homebrewCopy")}
				</V2Button>
			}
		/>
	);
}

/** Pi 内核行：展示内置 Pi SDK 版本与可选的本机 Pi CLI 版本 */
function PiKernelRow({ env }: { env: RuntimeEnvironmentStatus | null }) {
	const t = useT();
	const hintText = !env
		? "…"
		: env.piCliVersion
			? t("settings.v2.about.piKernelHintWithCli", { sdk: env.piSdkVersion, cli: env.piCliVersion })
			: t("settings.v2.about.piKernelHint", { sdk: env.piSdkVersion });
	return (
		<SettingRow
			testId="v2-about-pi-kernel"
			title={t("settings.v2.about.piKernel")}
			hint={
				<span className="v2-set-mono block truncate" title={env ? hintText : undefined}>
					{hintText}
				</span>
			}
			control={env ? <MetaTag>{`SDK v${env.piSdkVersion}`}</MetaTag> : undefined}
		/>
	);
}

function formatAntigravitySummary(env: RuntimeEnvironmentStatus | null, t: ReturnType<typeof useT>): string {
	if (!env) return "…";
	const agy = env.antigravity;
	const versionLabel =
		agy.source === "agy-cli"
			? agy.version
				? `agy ${agy.version}`
				: "agy CLI"
			: agy.source === "managed-acp"
				? agy.version
					? `ACP ${agy.version}`
					: "ACP"
				: t("settings.v2.about.antigravityNotDetected");
	const authLabel = !agy.loggedIn
		? t("settings.v2.about.antigravityNotSignedIn")
		: agy.account
			? t("settings.v2.about.antigravitySignedInAs", { account: agy.account })
			: agy.authMode === "profile-oauth"
				? t("settings.v2.about.antigravitySignedInProfile")
				: agy.authMode === "api-key"
					? t("settings.v2.about.antigravitySignedInApiKey")
					: t("settings.v2.about.antigravitySignedInLocal");
	return `${versionLabel} · ${authLabel}`;
}

/** Google Antigravity 运行时行：自动识别本机版本与登录账户，并提供手动更新与官网下载入口 */
function AntigravityRow({
	env,
	onRefreshEnv,
}: {
	env: RuntimeEnvironmentStatus | null;
	onRefreshEnv: () => Promise<void>;
}) {
	const t = useT();
	const [updating, setUpdating] = useState(false);
	const [updateResult, setUpdateResult] = useState<AntigravityUpdateResult | null>(null);
	const mountedRef = useRef(true);
	const updatingRef = useRef(false);

	useEffect(
		() => () => {
			mountedRef.current = false;
		},
		[],
	);

	const handleUpdate = useCallback(async () => {
		if (updatingRef.current) return;
		updatingRef.current = true;
		setUpdating(true);
		try {
			const result = await getPi().updateAntigravityRuntime();
			if (!mountedRef.current) return;
			setUpdateResult(result);
			await onRefreshEnv();
		} catch (error) {
			if (!mountedRef.current) return;
			setUpdateResult({
				ok: false,
				updated: false,
				version: env?.antigravity.version ?? null,
				message: error instanceof Error ? error.message : String(error),
			});
		} finally {
			updatingRef.current = false;
			if (mountedRef.current) setUpdating(false);
		}
	}, [env?.antigravity.version, onRefreshEnv]);

	const actionLabel = updating
		? t("settings.v2.about.antigravityUpdating")
		: env && !env.antigravity.installed
			? t("settings.v2.about.antigravityInstallUpdate")
			: t("settings.v2.about.antigravityCheckUpdate");
	const downloadUrl = isTrustedDownloadUrl(updateResult?.downloadUrl) ? updateResult.downloadUrl : undefined;

	const summary = formatAntigravitySummary(env, t);
	return (
		<SettingRow
			testId="v2-about-antigravity"
			title={t("settings.v2.about.antigravity")}
			hint={
				<span className="v2-set-mono block truncate" title={env ? summary : undefined}>
					{summary}
				</span>
			}
			control={
				<>
					<V2Button size="sm" disabled={updating} onClick={() => void handleUpdate()}>
						{actionLabel}
					</V2Button>
					{downloadUrl && (
						<V2Button size="sm" onClick={() => void getPi().openExternal(downloadUrl)}>
							{t("settings.v2.about.antigravityDownload")}
						</V2Button>
					)}
				</>
			}
		>
			{updateResult?.message && (
				<p className="v2-set-row-hint" role="status" aria-live="polite">
					{updateResult.message}
				</p>
			)}
			<StreamBar active={updating} />
		</SettingRow>
	);
}

function useAboutTabState() {
	const [info, setInfo] = useState<AppInfo | null>(null);
	const [env, setEnv] = useState<RuntimeEnvironmentStatus | null>(null);
	const desktopPrefs = useDesktopPrefsStore((s) => s.prefs);
	const mountedRef = useRef(true);
	const envSeqRef = useRef(0);

	const refreshEnv = useCallback(async () => {
		const seq = ++envSeqRef.current;
		try {
			const status = await getPi().getRuntimeEnvironmentStatus();
			if (mountedRef.current && seq === envSeqRef.current) setEnv(status);
		} catch {
			if (mountedRef.current && seq === envSeqRef.current) setEnv(null);
		}
	}, []);

	useEffect(() => {
		mountedRef.current = true;
		let cancelled = false;
		const pi = getPi();
		void pi
			.getAppInfo()
			.then((data) => {
				if (!cancelled) setInfo(data);
			})
			.catch(() => {
				if (!cancelled) setInfo(null);
			});
		if (typeof pi.loadUiState === "function") {
			void pi
				.loadUiState()
				.then((ui) => {
					if (!cancelled && ui?.desktop) {
						useDesktopPrefsStore.setState({ prefs: normalizeDesktopPrefs(ui.desktop) });
					}
				})
				.catch(() => undefined);
		}
		void refreshEnv();
		return () => {
			cancelled = true;
			mountedRef.current = false;
		};
	}, [refreshEnv]);

	const toggleAutoRestart = useCallback((next: boolean) => {
		const updated: DesktopPrefs = normalizeDesktopPrefs({
			...useDesktopPrefsStore.getState().prefs,
			autoRestartCoreUpdate: next,
		});
		useDesktopPrefsStore.setState({ prefs: updated });
		const pi = getPi();
		if (typeof pi.saveUiState !== "function") return;
		void pi.saveUiState({ desktop: updated }).catch((error) => {
			pushToast("error", "toast.uiStateSaveFailed", String((error as Error)?.message ?? error));
		});
	}, []);

	return { info, env, desktopPrefs, refreshEnv, toggleAutoRestart };
}

/** 关于：品牌锁字 + 地平线小景 / 双版本与更新 / 空闲自动重启 / Pi 内核 / Antigravity / 内置编队 / 数据去向 */
export function AboutTab() {
	const t = useT();
	const { info, env, desktopPrefs, refreshEnv, toggleAutoRestart } = useAboutTabState();

	return (
		<section
			id="v2-settings-panel-about"
			role="tabpanel"
			aria-labelledby="v2-settings-tab-about"
			aria-label={t("settings.v2.tab.about")}
			data-testid="v2-settings-about"
		>
			<div className="v2-set-about-hero">
				<WordmarkLockup
					size="compact"
					eyebrow="DRONE DESKTOP · WORKBENCH"
					subtitle={t("home.splash.subtitle")}
					status="done"
				/>
				<AboutHorizonVignette />
			</div>
			<GroupLabel>{t("settings.v2.about.group")}</GroupLabel>
			<Rows>
				<VersionRow info={info} autoRestart={desktopPrefs.autoRestartCoreUpdate} />
				<AutoRestartCoreUpdateRow checked={desktopPrefs.autoRestartCoreUpdate} onChange={toggleAutoRestart} />
				<HomebrewUpgradeRow />
				<PiKernelRow env={env} />
				<AntigravityRow env={env} onRefreshEnv={refreshEnv} />
				<SettingRow
					title={t("settings.v2.about.squadron")}
					hint={t("settings.v2.about.squadronHint")}
					control={<MetaTag>5 Bots</MetaTag>}
				/>
				<SettingRow
					title={t("settings.v2.about.privacy")}
					hint={t("settings.v2.about.privacyHint")}
					control={<StatusChip tone="ok">{t("settings.v2.about.privacyBadge")}</StatusChip>}
				/>
			</Rows>
		</section>
	);
}
