import type { ComputeHost, ComputeJob, ComputeSshConfigHost } from "@drone/shared";
import { useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { selectHosts, selectJobs, useComputeStore } from "../../stores/compute";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import { AddHostModal } from "./AddHostModal";
import { LocalDetail, RemoteDetail } from "./HostDetail";
import { HostRail, type RailHost } from "./HostRail";
import { hostTone, isActiveJob, jobsForHost, LOCAL_HOST_ID, unaddedSshConfigHosts } from "./host-model";
import { useHostActions } from "./use-host-actions";
import { type LocalEnv, useLocalEnv } from "./use-local-env";
import "../bots/bots.css";
import "./hosts.css";

type T = ReturnType<typeof useT>;

function runningMeta(jobs: ComputeJob[], hostId: string, t: T): string | undefined {
	const running = jobs.filter((job) => job.hostId === hostId && isActiveJob(job)).length;
	return running ? t("panel.compute.v2.running", { count: running }) : undefined;
}

function remoteRail(host: ComputeHost, jobs: ComputeJob[], probingId: string | null, t: T): RailHost {
	const latency = host.health.latencyMs;
	return {
		id: host.id,
		name: host.displayName,
		kindLabel:
			host.kind === "scheduler" ? t("panel.compute.v2.schedulerKind") : t("panel.compute.v2.sshKind"),
		tone: probingId === host.id ? "working" : hostTone(host.health.status),
		meta:
			runningMeta(jobs, host.id, t) ??
			(latency != null ? t("panel.compute.v2.latency", { ms: Math.round(latency) }) : ""),
	};
}

function localRail(local: LocalEnv, jobs: ComputeJob[], localIds: string[], t: T): RailHost {
	const running = localIds.map((id) => runningMeta(jobs, id, t)).find(Boolean);
	return {
		id: LOCAL_HOST_ID,
		name: local.env?.hostname ?? t("panel.compute.v2.thisMachine"),
		kindLabel: t("panel.compute.v2.localKind"),
		tone: local.loading ? "working" : local.env ? "ok" : "err",
		meta: running ?? t("panel.compute.v2.thisMachine"),
	};
}

/**
 * V2 主机页（负责人 ComputeView 原型）：左栏 = 本机 + 远程服务器与集群（Bot 页同一左栏模板），
 * 右侧 = 选中主机的连通状态、负载 / 规格、环境与挂载、科研计算作业、移除。数据全部来自 useComputeStore 与 pi.hostEnvironment。
 */
export function HostsView() {
	const t = useT();
	const hosts = useComputeStore(selectHosts);
	const jobs = useComputeStore(selectJobs);
	const local = useLocalEnv();
	const [selectedId, setSelectedId] = useState(LOCAL_HOST_ID);
	const [sshConfigHosts, setSshConfigHosts] = useState<ComputeSshConfigHost[]>([]);
	const actions = useHostActions(local, setSelectedId);

	useEffect(() => {
		void useComputeStore.getState().refresh();
		let live = true;
		const pi = getPi();
		if (typeof pi.listSshConfig === "function") {
			void pi
				.listSshConfig()
				.then((list) => {
					if (live) setSshConfigHosts(Array.isArray(list) ? list : []);
				})
				.catch(() => {
					if (live) setSshConfigHosts([]);
				});
		}
		return () => {
			live = false;
		};
	}, []);

	const localIds = hosts.filter((host) => host.kind === "local").map((host) => host.id);
	const remote = hosts.filter((host) => host.kind !== "local");
	const discovered = useMemo(() => unaddedSshConfigHosts(sshConfigHosts, remote), [sshConfigHosts, remote]);
	const selected = remote.find((host) => host.id === selectedId);
	const runningJobs = jobs.filter((job) => job.state === "running").length;
	return (
		<WorkbenchShell>
			<div className="v2-bot-view v2-hosts" data-testid="v2-hosts">
				<HostRail
					local={[localRail(local, jobs, localIds, t)]}
					remote={remote.map((host) => remoteRail(host, jobs, actions.probingId, t))}
					discovered={discovered}
					adoptingAlias={actions.adoptingAlias}
					selectedId={selected ? selected.id : LOCAL_HOST_ID}
					runningJobs={runningJobs}
					onSelect={setSelectedId}
					onAdd={() => actions.setAdding("open")}
					onAdoptSsh={(entry) => void actions.adoptSshHost(entry)}
				/>
				<main className="v2-bot-main">
					{selected ? (
						<RemoteDetail
							host={selected}
							probing={actions.probingId === selected.id}
							jobs={jobsForHost(jobs, selected.id)}
							onProbe={() => void actions.probeRemote(selected)}
							onRemove={() => void actions.remove(selected)}
						/>
					) : (
						<LocalDetail
							env={local.env}
							loading={local.loading}
							jobs={localIds.flatMap((id) => jobsForHost(jobs, id))}
							onProbe={() => void actions.probeLocal()}
						/>
					)}
				</main>
				{actions.adding !== "closed" && (
					<AddHostModal
						busy={actions.adding === "busy"}
						onClose={() => actions.setAdding("closed")}
						onSubmit={(form) => void actions.add(form)}
					/>
				)}
			</div>
		</WorkbenchShell>
	);
}
