import { formatBytes, type HostEnvironment, usagePercent } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { useT } from "../../i18n";

/** 70%+ amber, 90%+ red: a full disk or saturated CPU looks urgent without noisy decoration. */
export function meterTone(percent: number | null): "" | "warn" | "danger" {
	if (percent == null) return "";
	if (percent >= 90) return "danger";
	if (percent >= 70) return "warn";
	return "";
}

function clampPercent(value: number | null): number | null {
	if (value == null || !Number.isFinite(value)) return null;
	return Math.min(100, Math.max(0, Math.round(value)));
}

function LoadGauge({ label, percent, detail }: { label: string; percent: number | null; detail: string }) {
	const clamped = clampPercent(percent);
	const tone = meterTone(clamped);
	const fillClass = tone === "danger" ? "bg-err" : tone === "warn" ? "bg-warn" : "bg-ink";
	const textClass = tone === "danger" ? "text-err" : tone === "warn" ? "text-warn" : "text-ink";

	return (
		<div className="rounded-xl border border-border bg-canvas/50 p-4">
			<div className="flex items-baseline justify-between gap-2">
				<span className="text-[12px] font-medium text-ink-dim">{label}</span>
				<span className={`font-mono text-[20px] font-semibold tabular-nums leading-none ${textClass}`}>
					{clamped == null ? "—" : `${clamped}%`}
				</span>
			</div>
			<div className="mt-3 h-2 overflow-hidden rounded-full bg-hover">
				<div
					className={`h-full rounded-full transition-[width] ${fillClass}`}
					style={{ width: `${clamped ?? 0}%` }}
				/>
			</div>
			<p className="mt-2 truncate text-[11px] text-ink-faint" title={detail}>
				{detail}
			</p>
		</div>
	);
}

type HostEnvironmentStatus = "unknown" | "checking" | "healthy" | "offline";

function statusTone(status: HostEnvironmentStatus): string {
	if (status === "healthy") return "text-ok";
	if (status === "checking") return "text-warn";
	if (status === "offline") return "text-err";
	return "text-ink-dim";
}

function statusDot(status: HostEnvironmentStatus): string {
	if (status === "healthy") return "bg-ok";
	if (status === "checking") return "bg-warn";
	if (status === "offline") return "bg-err";
	return "bg-ink-faint";
}

/** 本机负载卡（#17 重做）：聚焦 CPU / 内存 / 硬盘三项实时负载，原始系统与工具版本默认折叠以保持一屏清爽。 */
export function HostEnvironmentView({
	env,
	loading,
	error,
	onRefresh,
	hideProbe = false,
}: {
	env: HostEnvironment | null;
	loading: boolean;
	error?: string | null;
	onRefresh: () => void;
	hideProbe?: boolean;
}) {
	const t = useT();
	const status: HostEnvironmentStatus = loading
		? "checking"
		: env
			? "healthy"
			: error
				? "offline"
				: "unknown";
	const cpuPercent = clampPercent(env?.cpu.loadPercent ?? null);
	const memPercent = env ? clampPercent(usagePercent(env.memory.totalBytes, env.memory.freeBytes)) : null;
	const diskPercent = env?.disk ? clampPercent(usagePercent(env.disk.totalBytes, env.disk.freeBytes)) : null;

	return (
		<section className="mb-4 host-env" data-testid="host-env">
			<div
				className="rounded-2xl border border-border bg-surface p-5 shadow-soft"
				data-testid="local-host-section"
			>
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div className="min-w-0">
						<div className="flex items-center gap-2">
							<h3 className="text-[14px] font-semibold text-ink">{t("panel.hostEnv.title")}</h3>
							{env && <span className="truncate font-mono text-[12px] text-ink-faint">{env.hostname}</span>}
						</div>
						<p className="mt-0.5 text-[12px] text-ink-dim">{t("panel.hostEnv.hint")}</p>
					</div>
					<div className="flex items-center gap-2">
						<span
							className={`inline-flex items-center gap-2 rounded-full border border-border px-3 py-1 text-[11px] font-medium ${statusTone(status)}`}
							role="status"
						>
							<span className={`h-2 w-2 rounded-full ${statusDot(status)}`} aria-hidden="true" />
							{t(`panel.hostEnv.status.${status}`)}
						</span>
						{!hideProbe && (
							<button type="button" className="panel-action" onClick={onRefresh} disabled={loading}>
								{loading ? t("panel.hostEnv.probing") : t("panel.hostEnv.probe")}
							</button>
						)}
					</div>
				</div>

				{error && (
					<p className="mt-3 rounded-lg border border-err/30 bg-err/5 px-3 py-2 text-xs text-err">{error}</p>
				)}

				{env && (
					<div className="mt-4 grid gap-3 sm:grid-cols-3">
						<LoadGauge
							label="CPU"
							percent={cpuPercent}
							detail={`${env.cpu.cores} ${t("panel.hostEnv.cores")} · ${env.cpu.model}`}
						/>
						<LoadGauge
							label={t("panel.hostEnv.memory")}
							percent={memPercent}
							detail={`${formatBytes(env.memory.totalBytes - env.memory.freeBytes)} / ${formatBytes(env.memory.totalBytes)}`}
						/>
						<LoadGauge
							label={t("panel.hostEnv.disk")}
							percent={diskPercent}
							detail={
								env.disk
									? `${formatBytes(env.disk.freeBytes)} ${t("panel.hostEnv.free")} / ${formatBytes(env.disk.totalBytes)}`
									: "—"
							}
						/>
					</div>
				)}
			</div>
		</section>
	);
}

export function HostEnvironmentCard({
	refreshSignal = 0,
	hideProbe = false,
}: {
	refreshSignal?: number;
	hideProbe?: boolean;
} = {}) {
	const [env, setEnv] = useState<HostEnvironment | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const refresh = useCallback(() => {
		setLoading(true);
		setError(null);
		window.pi
			.hostEnvironment()
			.then(
				(next) => {
					setEnv(next);
					setError(null);
				},
				(reason) => {
					setEnv(null);
					setError(reason instanceof Error ? reason.message : String(reason));
				},
			)
			.finally(() => setLoading(false));
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: refreshSignal is the page-level re-probe trigger
	useEffect(() => refresh(), [refresh, refreshSignal]);
	return (
		<HostEnvironmentView
			env={env}
			error={error}
			loading={loading}
			onRefresh={refresh}
			hideProbe={hideProbe}
		/>
	);
}

/** 主机 · 设置：只读权限展示（保留导出，按需折叠查看）。 */
export function HostPermissions({
	authState,
	managed,
	capabilities,
	workspaceRoot,
	defaultOpen = false,
}: {
	authState: string;
	managed: boolean;
	capabilities: string[];
	workspaceRoot?: string;
	defaultOpen?: boolean;
}) {
	const t = useT();
	return (
		<details className="host-perms" open={defaultOpen}>
			<summary>{t("panel.hostEnv.permissions")}</summary>
			<dl className="host-env-table">
				<div>
					<dt>{t("panel.hostEnv.auth")}</dt>
					<dd>{authState}</dd>
				</div>
				<div>
					<dt>{t("panel.hostEnv.managed")}</dt>
					<dd>{managed ? t("panel.hostEnv.yes") : t("panel.hostEnv.no")}</dd>
				</div>
				<div>
					<dt>{t("panel.hostEnv.scope")}</dt>
					<dd className="font-mono">{workspaceRoot || "—"}</dd>
				</div>
				<div>
					<dt>{t("panel.hostEnv.capabilities")}</dt>
					<dd>{capabilities.length ? capabilities.join(", ") : "—"}</dd>
				</div>
			</dl>
		</details>
	);
}
