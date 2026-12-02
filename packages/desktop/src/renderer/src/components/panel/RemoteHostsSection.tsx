import type { ComputeHost, ComputeSshConfigHost } from "@drone/shared";
import { type FormEvent, useState } from "react";
import { type MessageKey, useT } from "../../i18n";
import { PlusIcon } from "../icons";
import {
	EMPTY_HOST_FORM,
	type HostFormState,
	ManualHostForm,
	SshConfigDropdown,
} from "./RemoteHostAddControls";

export { EMPTY_HOST_FORM, type HostFormState };

function statusTone(status: string): string {
	if (status === "healthy" || status === "ready") return "text-ok";
	if (status === "checking" || status === "degraded") return "text-warn";
	if (status === "offline" || status === "blocked") return "text-err";
	return "text-ink-dim";
}

function statusDot(status: string): string {
	if (status === "healthy" || status === "ready") return "bg-ok";
	if (status === "checking" || status === "degraded") return "bg-warn";
	if (status === "offline" || status === "blocked") return "bg-err";
	return "bg-ink-faint";
}

function RemoteHostCard({
	host,
	checked,
	previewing,
	onCheckEnvironment,
	onPreviewPlan,
	onConfirmRun,
	onOpenTerminal,
	onRemove,
}: {
	host: ComputeHost;
	checked: boolean;
	previewing: boolean;
	onCheckEnvironment: () => void;
	onPreviewPlan: () => void;
	onConfirmRun: () => void;
	onOpenTerminal: () => void;
	onRemove: () => void;
}) {
	const t = useT();
	const endpointText = `${host.user ? `${host.user}@` : ""}${host.endpoint || host.alias}${host.port ? `:${host.port}` : ""}`;
	return (
		<li
			className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-canvas/50 p-4 transition-colors hover:border-border-strong"
			data-testid={`compute-host-${host.id}`}
		>
			<div>
				<div className="flex items-start justify-between gap-2">
					<div className="min-w-0">
						<strong className="block truncate text-[13px] font-semibold text-ink">{host.displayName}</strong>
						<span className="mt-0.5 block truncate font-mono text-[11px] text-ink-dim" title={endpointText}>
							{endpointText}
						</span>
					</div>
					<span
						className={`inline-flex shrink-0 items-center gap-2 rounded-full border border-border bg-surface px-2 py-0.5 text-[11px] font-medium ${statusTone(host.health.status)}`}
						role="status"
					>
						<span className={`h-2 w-2 rounded-full ${statusDot(host.health.status)}`} aria-hidden="true" />
						{t(`panel.compute.status.${host.health.status}` as MessageKey)}
						{host.health.latencyMs != null && (
							<span className="font-mono text-[10px] text-ink-faint">
								{Math.round(host.health.latencyMs)}ms
							</span>
						)}
					</span>
				</div>
				{host.health.details && (host.health.status === "offline" || host.health.status === "blocked") && (
					<p
						className="mt-2 line-clamp-3 break-words text-[11px] leading-snug text-err"
						title={host.health.details}
						data-testid="compute-host-health-detail"
					>
						{host.health.details}
					</p>
				)}
				{host.workspaceRoot && (
					<p className="mt-2 truncate font-mono text-[11px] text-ink-faint" title={host.workspaceRoot}>
						{t("panel.compute.workspaceRootLabel")}: {host.workspaceRoot}
					</p>
				)}
			</div>

			<div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
				<button type="button" className="panel-action" onClick={onCheckEnvironment}>
					{t("panel.compute.testConnectivity")}
				</button>
				<button
					type="button"
					className="panel-action"
					onClick={onOpenTerminal}
					disabled={host.authState !== "ready"}
				>
					{t("panel.compute.openTerminal")}
				</button>
				<button
					type="button"
					className="panel-action"
					onClick={onPreviewPlan}
					disabled={!checked || host.authState !== "ready"}
				>
					{t("panel.compute.previewPlan")}
				</button>
				<button
					type="button"
					className="ml-auto text-[11px] text-ink-faint hover:text-err"
					onClick={onRemove}
				>
					{t("panel.compute.remove")}
				</button>
			</div>

			{previewing && (
				<div
					className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2"
					data-testid={`compute-plan-${host.id}`}
				>
					<div className="min-w-0 text-[11px]">
						<p className="font-medium text-ink">nf-core/rnaseq · {t("panel.compute.planVersion")}</p>
						<p className="truncate text-ink-dim">{t("panel.compute.planSummary")}</p>
					</div>
					<button
						type="button"
						className="shrink-0 rounded-lg bg-ink px-3 py-1 text-[11px] font-medium text-on-ink hover:opacity-90 disabled:opacity-40"
						onClick={onConfirmRun}
						disabled={host.authState !== "ready"}
					>
						{t("panel.compute.confirmAndRun")}
					</button>
				</div>
			)}
		</li>
	);
}

/** 远程主机栏（#17 #19 重做）：顶部集成 SSH 配置下拉菜单与手动添加，2 列紧凑卡片展示连通性与延迟。 */
export function RemoteHostsSection({
	hosts,
	sshConfigHosts,
	sshConfigLoading,
	checkedHostIds,
	previewHostId,
	hostForm,
	onHostFormChange,
	onDiscoverSsh,
	onAddSshHost,
	onAddManualHost,
	onCheckEnvironment,
	onPreviewPlan,
	onConfirmRun,
	onOpenTerminal,
	onRemoveHost,
}: {
	hosts: ComputeHost[];
	sshConfigHosts: ComputeSshConfigHost[];
	sshConfigLoading: boolean;
	checkedHostIds: Set<string>;
	previewHostId: string | null;
	hostForm: HostFormState;
	onHostFormChange: (next: HostFormState) => void;
	onDiscoverSsh: () => void;
	onAddSshHost: (entry: ComputeSshConfigHost) => void;
	onAddManualHost: (event: FormEvent) => void;
	onCheckEnvironment: (host: ComputeHost) => void;
	onPreviewPlan: (hostId: string) => void;
	onConfirmRun: (host: ComputeHost) => void;
	onOpenTerminal: (host: ComputeHost) => void;
	onRemoveHost: (hostId: string) => void;
}) {
	const t = useT();
	const [manualOpen, setManualOpen] = useState(false);

	return (
		<section
			className="mb-4 rounded-2xl border border-border bg-surface p-5 shadow-soft"
			data-testid="remote-host-section"
		>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="min-w-0">
					<div className="flex items-center gap-2">
						<h3 className="text-[14px] font-semibold text-ink">{t("panel.compute.hosts")}</h3>
						<span className="rounded-full bg-hover px-2 py-0.5 text-[11px] tabular-nums text-ink-dim">
							{hosts.length}
						</span>
					</div>
					<p className="mt-0.5 text-[12px] text-ink-dim">{t("panel.compute.hostsHint")}</p>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<SshConfigDropdown
						hosts={hosts}
						sshConfigHosts={sshConfigHosts}
						loading={sshConfigLoading}
						onDiscover={onDiscoverSsh}
						onAdd={onAddSshHost}
					/>
					<button
						type="button"
						className="inline-flex items-center gap-1 rounded-lg bg-ink px-3 py-1 text-[12px] font-medium text-on-ink transition-opacity hover:opacity-90"
						onClick={() => setManualOpen((v) => !v)}
					>
						<PlusIcon size={12} />
						{t("panel.compute.manualAddShort")}
					</button>
				</div>
			</div>

			{manualOpen && (
				<ManualHostForm
					form={hostForm}
					onChange={onHostFormChange}
					onSubmit={(event) => {
						onAddManualHost(event);
						setManualOpen(false);
					}}
					onClose={() => setManualOpen(false)}
				/>
			)}

			{hosts.length > 0 ? (
				<ul className="mt-4 grid gap-3 md:grid-cols-2">
					{hosts.map((host) => (
						<RemoteHostCard
							key={host.id}
							host={host}
							checked={checkedHostIds.has(host.id)}
							previewing={previewHostId === host.id}
							onCheckEnvironment={() => onCheckEnvironment(host)}
							onPreviewPlan={() => onPreviewPlan(host.id)}
							onConfirmRun={() => onConfirmRun(host)}
							onOpenTerminal={() => onOpenTerminal(host)}
							onRemove={() => onRemoveHost(host.id)}
						/>
					))}
				</ul>
			) : (
				<p className="mt-4 rounded-xl border border-dashed border-border bg-canvas/50 py-6 text-center text-[12px] text-ink-faint">
					{t("panel.compute.noHosts")}
				</p>
			)}
		</section>
	);
}
