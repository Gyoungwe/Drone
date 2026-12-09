import { type CSSProperties, useId, useState } from "react";
import { type Language, useI18nStore, useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { useIsMobileLayout } from "../mobile/use-mobile-layout";
import { MetaTag, PopoverCard, StatusChip, V2Button } from "../primitives";
import {
	buildComputeRowModel,
	buildModelRowModel,
	type HostRowViewModel,
	summarizeStatusBarHosts,
	type TranslateFn,
} from "./statusbar-hosts-model";
import { type UseStatusBarHostsResult, useStatusBarHosts } from "./use-statusbar-hosts";

function HostRow({ row, onAction }: { row: HostRowViewModel; onAction: () => void }) {
	return (
		<div className="v2-sb-host-item" data-testid={row.testId}>
			<div className="v2-sb-host-top">
				<div className="v2-sb-host-name-wrap">
					<span className="v2-sb-host-name">{row.name}</span>
					{row.badge && <MetaTag tone="accent">{row.badge}</MetaTag>}
				</div>
				<div className="v2-sb-host-actions">
					<StatusChip tone={row.tone}>{row.statusLabel}</StatusChip>
					<V2Button
						size="xs"
						variant="ghost"
						disabled={row.busy}
						data-testid={row.actionTestId}
						onClick={onAction}
					>
						{row.actionLabel}
					</V2Button>
				</div>
			</div>
			<div className="v2-sb-host-sub">
				{row.meta && <MetaTag title={row.meta}>{row.meta}</MetaTag>}
				{row.subText && (
					<span
						className={row.subError ? "v2-sb-host-err" : "v2-sb-host-spec"}
						title={row.subTitle ?? row.subText}
					>
						{row.subText}
					</span>
				)}
			</div>
			{row.extraError && (
				<div className="v2-sb-host-err" title={row.extraErrorTitle ?? row.extraError}>
					{row.extraError}
				</div>
			)}
		</div>
	);
}

function HostPopoverContent({
	state,
	headSub,
	lang,
	t,
	onClose,
}: {
	state: UseStatusBarHostsResult;
	headSub: string;
	lang: Language;
	t: TranslateFn;
	onClose: () => void;
}) {
	return (
		<>
			<div className="v2-sb-pop-head">
				<span className="v2-sb-pop-title">{t("workbench.statusBar.hostsTitle")}</span>
				<span className="v2-sb-pop-sub">{headSub}</span>
			</div>
			<div className="v2-sb-groups v2-sb-host-groups">
				{state.computeHosts.length > 0 && (
					<div className="v2-sb-group">
						<div className="v2-sb-group-name">{t("workbench.statusBar.hostsComputeGroup")}</div>
						{state.computeHosts.map((h) => (
							<HostRow
								key={h.id}
								row={buildComputeRowModel(h, state, lang, t)}
								onAction={() => void state.probeComputeHost(h.id)}
							/>
						))}
					</div>
				)}
				{state.modelHosts.length > 0 && (
					<div className="v2-sb-group">
						<div className="v2-sb-group-name">{t("workbench.statusBar.hostsModelGroup")}</div>
						{state.modelHosts.map((m) => (
							<HostRow
								key={m.id}
								row={buildModelRowModel(m, state, lang, t)}
								onAction={() => void state.testModelHost(m.id)}
							/>
						))}
					</div>
				)}
			</div>
			<div className="v2-sb-pop-foot">
				<div className="v2-sb-host-foot-links">
					<V2Button
						size="xs"
						variant="ghost"
						data-testid="statusbar-hosts-manage"
						onClick={() => {
							onClose();
							useUiStore.getState().setView("hosts");
						}}
					>
						{t("workbench.statusBar.hostsManageHosts")}
					</V2Button>
					<V2Button
						size="xs"
						variant="ghost"
						data-testid="statusbar-hosts-models"
						onClick={() => {
							onClose();
							useSettingsStore.getState().openWith("models");
						}}
					>
						{t("workbench.statusBar.hostsModelSettings")}
					</V2Button>
				</div>
				<V2Button
					size="xs"
					variant="ghost"
					disabled={state.probingAll}
					data-testid="statusbar-hosts-probe-all"
					onClick={() => void state.probeAll()}
				>
					{state.probingAll ? t("workbench.statusBar.hostsChecking") : t("workbench.statusBar.hostsProbeAll")}
				</V2Button>
			</div>
		</>
	);
}

export interface StatusBarHostCardProps {
	readonly initialDelayMs?: number;
	readonly state?: UseStatusBarHostsResult;
}

/** 底边栏专属「主机连接状态卡片」：静默聚合算力主机与私有/自定义模型服务，点击弹出明细。 */
export function StatusBarHostCard({ initialDelayMs, state: externalState }: StatusBarHostCardProps = {}) {
	const t = useT();
	const lang = useI18nStore((s) => s.language);
	const isMobile = useIsMobileLayout();
	const cwd = useSessionsStore((s) => s.cwd);
	const internal = useStatusBarHosts({ enabled: !externalState && !isMobile, cwd, initialDelayMs });
	const state = externalState ?? internal;
	const [open, setOpen] = useState(false);
	const popoverId = useId();
	const anchorName = "--v2-sb-hosts";

	if (isMobile || (state.computeHosts.length === 0 && state.modelHosts.length === 0)) return null;
	const summary = summarizeStatusBarHosts(state, t);

	return (
		<>
			<button
				type="button"
				className="v2-sb-quota-trigger"
				style={{ anchorName } as CSSProperties}
				aria-expanded={open}
				aria-controls={popoverId}
				aria-label={t("workbench.statusBar.hostsAria")}
				data-testid="statusbar-hosts-trigger"
				onClick={() => setOpen((prev) => !prev)}
			>
				<span className="v2-sb-dot" data-tone={summary.tone} aria-hidden="true" />
				<span className="v2-sb-host-label">{summary.triggerText}</span>
			</button>

			<PopoverCard
				id={popoverId}
				anchorName={anchorName}
				placement="top-end"
				open={open}
				onOpenChange={setOpen}
				ariaLabel={t("workbench.statusBar.hostsTitle")}
				className="v2-sb-popover v2-sb-host-popover"
				testId="statusbar-hosts-popover"
			>
				<HostPopoverContent
					state={state}
					headSub={summary.headSub}
					lang={lang}
					t={t}
					onClose={() => setOpen(false)}
				/>
			</PopoverCard>
		</>
	);
}
