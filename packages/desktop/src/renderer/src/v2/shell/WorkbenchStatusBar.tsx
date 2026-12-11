import type { SubscriptionQuotaBucket, SubscriptionQuotaProvider } from "@drone/shared";
import { type CSSProperties, useId, useState } from "react";
import { type Language, useI18nStore, useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useIsMobileLayout } from "../mobile/use-mobile-layout";
import { CountBadge, PopoverCard, V2Button } from "../primitives";
import { formatClockTime, formatResetCountdown, quotaTone, selectSummaryBuckets } from "./quota-format";
import { StatusBarHostCard } from "./StatusBarHostCard";
import { useStatusBarHosts } from "./use-statusbar-hosts";
import { useSubscriptionQuota } from "./use-subscription-quota";
import "./workbench-status-bar.css";

function CompactBucket({
	bucket,
	nowMs,
	lang,
}: {
	bucket: SubscriptionQuotaBucket;
	nowMs: number;
	lang: Language;
}) {
	const t = useT();
	const tone = quotaTone(bucket.usedPercent);
	const countdown = formatResetCountdown(bucket.resetAt, nowMs, lang);
	return (
		<span className="v2-sb-bucket" data-tone={tone}>
			<span>{bucket.label}</span>
			<span className="v2-sb-pct">{t("workbench.statusBar.usedPercent", { used: bucket.usedPercent })}</span>
			{countdown.compact && <span className="v2-sb-countdown">· {countdown.compact}</span>}
		</span>
	);
}

function OtherProvidersQuota({ providers }: { providers: readonly SubscriptionQuotaProvider[] }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const id = useId();
	const anchorName = `--v2-sb-other-${id.replaceAll(":", "")}`;
	if (providers.length === 0) return null;
	return (
		<>
			<V2Button
				variant="ghost"
				size="xs"
				className="v2-sb-other-trigger"
				style={{ anchorName } as CSSProperties}
				aria-expanded={open}
				aria-controls={id}
				onClick={() => setOpen((current) => !current)}
			>
				<CountBadge count={providers.length} />
				{t("workbench.statusBar.otherProviders")}
			</V2Button>
			{open && (
				<PopoverCard
					id={id}
					anchorName={anchorName}
					placement="top-end"
					open={open}
					onOpenChange={setOpen}
					ariaLabel={t("workbench.statusBar.otherProviders")}
					className="v2-sb-popover"
				>
					<div className="v2-sb-other-list">
						{providers.map((provider) => {
							const summary = selectSummaryBuckets(provider, null, null);
							return (
								<div key={provider.providerId} className="v2-sb-other-row">
									<strong>{provider.label}</strong>
									{summary?.fiveHour && (
										<span>
											{summary.fiveHour.label} ·{" "}
											{t("workbench.statusBar.usedPercent", { used: summary.fiveHour.usedPercent })}
										</span>
									)}
								</div>
							);
						})}
					</div>
				</PopoverCard>
			)}
		</>
	);
}

function ProviderQuotaItem({
	provider,
	index,
	currentModelId,
	currentProviderId,
	loading,
	onRefresh,
}: {
	provider: SubscriptionQuotaProvider;
	index: number;
	currentModelId: string | null;
	currentProviderId: string | null;
	loading: boolean;
	onRefresh: () => void;
}) {
	const t = useT();
	const lang = useI18nStore((s) => s.language);
	const [open, setOpen] = useState(false);
	const popoverId = useId();
	const anchorName = `--v2-sb-quota-${index}`;
	const summary = selectSummaryBuckets(provider, currentModelId, currentProviderId);
	if (!summary) return null;

	const nowMs = Date.now();
	const tone = quotaTone(summary.worstUsedPercent);
	const triggerStyle = { anchorName } as CSSProperties;

	return (
		<>
			<button
				type="button"
				className="v2-sb-quota-trigger"
				style={triggerStyle}
				aria-expanded={open}
				aria-controls={popoverId}
				aria-label={t("workbench.statusBar.quotaAria", { provider: provider.label })}
				data-testid={`statusbar-quota-${provider.providerId}`}
				onClick={() => setOpen((prev) => !prev)}
			>
				<span className="v2-sb-dot" data-tone={tone} aria-hidden="true" />
				<span className="v2-sb-provider">{provider.label}</span>
				{summary.fiveHour && <CompactBucket bucket={summary.fiveHour} nowMs={nowMs} lang={lang} />}
				{summary.fiveHour && summary.weekly && (
					<span className="v2-sb-sep" aria-hidden="true">
						·
					</span>
				)}
				{summary.weekly && <CompactBucket bucket={summary.weekly} nowMs={nowMs} lang={lang} />}
				{provider.stale && <span className="v2-sb-stale">{t("workbench.statusBar.staleHint")}</span>}
			</button>

			<PopoverCard
				id={popoverId}
				anchorName={anchorName}
				placement="top-end"
				open={open}
				onOpenChange={setOpen}
				ariaLabel={`${provider.label} ${t("workbench.statusBar.quotaTitle")}`}
				className="v2-sb-popover"
				testId={`statusbar-quota-popover-${provider.providerId}`}
			>
				<div className="v2-sb-pop-head">
					<span className="v2-sb-pop-title">{provider.label}</span>
					<span className="v2-sb-pop-sub">{t("workbench.statusBar.quotaTitle")}</span>
				</div>
				<div className="v2-sb-groups">
					{provider.groups.map((group) => (
						<div key={group.name} className="v2-sb-group">
							<div className="v2-sb-group-name">{group.name}</div>
							{group.buckets.map((bucket) => {
								const bTone = quotaTone(bucket.usedPercent);
								const reset = formatResetCountdown(bucket.resetAt, nowMs, lang);
								const stats = t("workbench.statusBar.usedRemaining", {
									used: bucket.usedPercent,
									remaining: bucket.remainingPercent,
								});
								return (
									<div key={bucket.id} className="v2-sb-row">
										<div className="v2-sb-row-head">
											<span className="v2-sb-row-label">{bucket.label}</span>
											<span className="v2-sb-row-stats">{stats}</span>
										</div>
										<progress
											className="v2-sb-progress"
											data-tone={bTone}
											max={100}
											value={bucket.usedPercent}
											aria-label={`${group.name} ${bucket.label}: ${stats}`}
										/>
										{reset.detail && <div className="v2-sb-row-reset">{reset.detail}</div>}
									</div>
								);
							})}
						</div>
					))}
				</div>
				<div className="v2-sb-pop-foot">
					<span className="v2-sb-pop-foot-meta" title={provider.error}>
						{t("workbench.statusBar.updatedAt", { time: formatClockTime(provider.fetchedAt) })}
						{provider.stale ? ` · ${t("workbench.statusBar.staleHint")}` : ""}
					</span>
					<V2Button
						size="xs"
						variant="ghost"
						disabled={loading}
						data-testid="statusbar-quota-refresh"
						onClick={onRefresh}
					>
						{loading ? t("workbench.statusBar.refreshing") : t("workbench.statusBar.refresh")}
					</V2Button>
				</div>
			</PopoverCard>
		</>
	);
}

export interface WorkbenchStatusBarProps {
	readonly initialDelayMs?: number;
	readonly pollIntervalMs?: number;
}

/** 全宽 24px 桌面底部状态栏（仅桌面端渲染，移动端不挂载）。 */
export function WorkbenchStatusBar({ initialDelayMs, pollIntervalMs }: WorkbenchStatusBarProps = {}) {
	const t = useT();
	const isMobile = useIsMobileLayout();
	const cwd = useSessionsStore((s) => s.cwd);
	const currentModelId = useSessionsStore((s) => s.currentModel?.modelId ?? null);
	const currentProviderId = useSessionsStore((s) => s.currentModel?.provider ?? null);
	const { snapshot, loading, refresh } = useSubscriptionQuota({
		enabled: !isMobile,
		initialDelayMs,
		pollIntervalMs,
	});
	const hostState = useStatusBarHosts({
		enabled: !isMobile,
		cwd,
		initialDelayMs: initialDelayMs !== undefined ? initialDelayMs : undefined,
	});

	if (isMobile) return null;

	const providers = snapshot?.providers ?? [];
	const hasHosts = hostState.computeHosts.length > 0 || hostState.modelHosts.length > 0;
	const matchingProviderIndex = providers.findIndex((provider) => provider.providerId === currentProviderId);
	const activeProviderIndex =
		matchingProviderIndex >= 0
			? matchingProviderIndex
			: currentProviderId
				? -1
				: providers.length > 0
					? 0
					: -1;
	const activeProvider = activeProviderIndex >= 0 ? providers[activeProviderIndex] : undefined;
	const otherProviders = providers.filter((provider) => provider !== activeProvider);

	return (
		<section
			className="v2-statusbar"
			aria-label={t("workbench.statusBar.region")}
			data-testid="workbench-status-bar"
		>
			<div className="v2-sb-left" aria-hidden="true" />
			<div className="v2-sb-right">
				{hasHosts && <StatusBarHostCard state={hostState} />}
				{hasHosts && activeProvider && (
					<span className="v2-sb-sep" aria-hidden="true">
						·
					</span>
				)}
				{activeProvider && (
					<ProviderQuotaItem
						provider={activeProvider}
						index={activeProviderIndex}
						currentModelId={currentModelId}
						currentProviderId={
							activeProviderIndex === matchingProviderIndex
								? currentProviderId
								: (activeProvider?.providerId ?? currentProviderId)
						}
						loading={loading}
						onRefresh={() => void refresh()}
					/>
				)}
				<OtherProvidersQuota providers={otherProviders} />
			</div>
		</section>
	);
}
