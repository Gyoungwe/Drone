import { getPi } from "../../api";
import { useT } from "../../i18n";
import { selectHosts, selectJobs, useComputeStore } from "../../stores/compute";
import { RefreshIcon } from "../icons";
import { PageHeader } from "../ui/PageHeader";
import { ComputeJobsStrip } from "./ComputeJobsStrip";
import { useComputeActions } from "./compute-actions";
import { HostEnvironmentCard } from "./HostEnvironmentCard";
import { RemoteHostsSection } from "./RemoteHostsSection";

/**
 * 主机（计算）页（#17 #18 #19 单屏重设计）：
 * - 本机仅展示 CPU / 内存 / 硬盘三项实时负载（修复 CPU 500% 溢出）；
 * - 远程主机采用 2 列紧凑卡片突出连通性与延迟；
 * - 本机 SSH 配置收拢进顶部下拉菜单；移除冗余「初始化与健康检查」区块，整页压缩至一屏内。
 */
export function ComputePane({ page = false }: { page?: boolean } = {}) {
	const t = useT();
	const hosts = useComputeStore(selectHosts);
	const jobs = useComputeStore(selectJobs);
	const logsByJob = useComputeStore((state) => state.logsByJob);
	const error = useComputeStore((state) => state.error);
	const actions = useComputeActions();
	const terminal = useComputeStore((state) =>
		actions.terminalId ? state.terminals[actions.terminalId] : undefined,
	);

	const sendTerminal = async () => {
		if (!actions.terminalId || !actions.terminalInput) return;
		await useComputeStore.getState().writeTerminal(actions.terminalId, `${actions.terminalInput}\n`);
		actions.setTerminalInput("");
	};

	const openMultiqc = (path: string) => {
		void getPi()
			.openResourceExternal(path)
			.catch((reason) =>
				useComputeStore.setState({ error: reason instanceof Error ? reason.message : String(reason) }),
			);
	};

	return (
		<div className={page ? "" : "context-pane bg-surface"} data-testid="compute-pane">
			{page ? (
				<PageHeader
					title={t("panel.compute.pageTitle")}
					description={t("panel.compute.pageSubtitle")}
					actions={
						<button
							type="button"
							className="inline-flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs font-medium text-ink-2 transition-colors hover:bg-hover"
							onClick={actions.refreshAll}
						>
							<RefreshIcon size={13} />
							{t("panel.compute.refresh")}
						</button>
					}
				/>
			) : (
				<div className="mb-3 flex items-start justify-between gap-2 border-b border-border pb-3">
					<div>
						<h3 className="text-[14px] font-medium tracking-tight text-ink">{t("panel.compute.title")}</h3>
						<p className="mt-1 text-[11px] leading-relaxed text-ink-faint">{t("panel.compute.subtitle")}</p>
					</div>
					<button type="button" className="panel-action" onClick={actions.refreshAll}>
						{t("panel.compute.refresh")}
					</button>
				</div>
			)}

			{error && (
				<p className="mb-4 rounded-xl border border-err/30 bg-err/5 px-4 py-3 text-xs text-err">{error}</p>
			)}

			<div className={page ? "mt-5" : undefined}>
				<HostEnvironmentCard refreshSignal={actions.probeSignal} hideProbe={page} />
				<RemoteHostsSection
					hosts={hosts}
					sshConfigHosts={actions.sshConfigHosts}
					sshConfigLoading={actions.sshConfigLoading}
					checkedHostIds={actions.checkedHostIds}
					previewHostId={actions.previewHostId}
					hostForm={actions.hostForm}
					onHostFormChange={actions.setHostForm}
					onDiscoverSsh={() => void actions.discoverSshHosts()}
					onAddSshHost={(entry) => void actions.addSshConfigHost(entry)}
					onAddManualHost={(event) => void actions.addManualHost(event)}
					onCheckEnvironment={(host) => void actions.checkEnvironment(host)}
					onPreviewPlan={actions.setPreviewHostId}
					onConfirmRun={(host) => void actions.confirmAndRun(host)}
					onOpenTerminal={(host) => void actions.startTerminal(host)}
					onRemoveHost={(id) => void actions.removeHost(id)}
				/>
				<ComputeJobsStrip
					jobs={jobs}
					selectedJobId={actions.selectedJobId}
					selectedLogText={actions.selectedJobId ? logsByJob[actions.selectedJobId]?.text : undefined}
					terminal={terminal}
					terminalInput={actions.terminalInput}
					onSelectJob={(id) => {
						actions.setSelectedJobId(id);
						void actions.loadLogs(id);
					}}
					onCancelJob={(id) => void actions.cancelJob(id)}
					onOpenMultiqc={openMultiqc}
					onTerminalInputChange={actions.setTerminalInput}
					onSendTerminal={() => void sendTerminal()}
					onCloseTerminal={(id) => {
						void actions.closeTerminal(id);
						actions.setTerminalId(null);
					}}
				/>
			</div>
		</div>
	);
}
