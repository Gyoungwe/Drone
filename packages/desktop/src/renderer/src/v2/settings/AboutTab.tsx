import type { AntigravityUpdateResult, AppInfo, RuntimeEnvironmentStatus } from "@drone/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { WordmarkLockup } from "../../components/ui/WordmarkLockup";
import { useT } from "../../i18n";
import { useUpdateStore } from "../../stores/update";
import { MetaTag, StatusChip, V2Button } from "../primitives";
import { updateAction } from "../update-action";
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

/** 静态地平线小景：天文太阳 + 起伏地平线 + 蒲公英 / 石块 / 嫩枝 / 麦穗（1px 线描，全部走语义 Token） */
function HorizonVignette() {
	return (
		<svg viewBox="0 0 420 58" className="v2-set-vignette" fill="none" aria-hidden="true">
			<circle cx="356" cy="16" r="6.5" stroke="var(--color-sun-stroke)" strokeWidth="1.2" />
			<circle
				cx="356"
				cy="16"
				r="11"
				stroke="var(--color-border-strong)"
				strokeWidth="0.9"
				strokeDasharray="2 3"
			/>
			<path d="M 16 44 Q 120 34, 215 41 T 404 43" stroke="var(--color-border-strong)" strokeWidth="1.2" />
			<line x1="88" y1="40" x2="88" y2="27" stroke="var(--color-ok)" strokeWidth="1.1" />
			<circle
				cx="88"
				cy="25"
				r="3.5"
				stroke="var(--color-ink-dim)"
				strokeWidth="1"
				strokeDasharray="1.5 1.8"
			/>
			<path
				d="M 152 40 L 157 35 L 164 36.5 L 168 40 Z"
				fill="var(--color-surface)"
				stroke="var(--color-ink-faint)"
				strokeWidth="1"
			/>
			<path d="M 218 41 Q 217 33, 219 28" stroke="var(--color-ok)" strokeWidth="1.2" />
			<ellipse cx="215" cy="34" rx="3" ry="1.5" transform="rotate(-30 215 34)" fill="var(--color-ok)" />
			<ellipse cx="222" cy="32" rx="3" ry="1.5" transform="rotate(30 222 32)" fill="var(--color-ok)" />
			<path d="M 326 42 L 326 27" stroke="var(--color-ink-2)" strokeWidth="1.1" />
			<ellipse
				cx="323.5"
				cy="31"
				rx="1.4"
				ry="2.2"
				transform="rotate(-25 323.5 31)"
				fill="var(--color-stream-head)"
			/>
			<ellipse
				cx="328.5"
				cy="30"
				rx="1.4"
				ry="2.2"
				transform="rotate(25 328.5 30)"
				fill="var(--color-stream-head)"
			/>
		</svg>
	);
}

/** 版本行：更新按钮走 updateAction 状态机（检查 → 下载 vX → 重启安装） */
function VersionRow({ info }: { info: AppInfo | null }) {
	const t = useT();
	const state = useUpdateStore((s) => s.state);
	const item = updateAction(state, info, t);
	const busy = state?.phase === "checking" || state?.phase === "downloading";
	const versionText = info
		? `Drone ${info.version}（Electron ${info.electron} · ${info.platform}-${info.arch}）`
		: "…";
	return (
		<SettingRow
			title={t("settings.v2.about.version")}
			hint={
				<span className="v2-set-mono block truncate" title={info ? versionText : undefined}>
					{versionText}
				</span>
			}
			control={
				<V2Button variant="primary" size="sm" disabled={item.disabled} onClick={item.onSelect}>
					{item.label}
				</V2Button>
			}
		>
			<StreamBar active={busy} />
		</SettingRow>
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

/** 关于：品牌锁字 + 地平线小景 / 版本与检查更新 / Pi 内核 / Antigravity / 内置编队 / 数据去向 */
export function AboutTab() {
	const t = useT();
	const [info, setInfo] = useState<AppInfo | null>(null);
	const [env, setEnv] = useState<RuntimeEnvironmentStatus | null>(null);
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
		void getPi()
			.getAppInfo()
			.then((data) => {
				if (!cancelled) setInfo(data);
			})
			.catch(() => {
				if (!cancelled) setInfo(null);
			});
		void refreshEnv();
		return () => {
			cancelled = true;
			mountedRef.current = false;
		};
	}, [refreshEnv]);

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
				<HorizonVignette />
			</div>
			<GroupLabel>{t("settings.v2.about.group")}</GroupLabel>
			<Rows>
				<VersionRow info={info} />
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
