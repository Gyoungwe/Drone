import type { ComputeHost, HostEnvironment } from "@drone/shared";
import { useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { askConfirm } from "../confirm-store";
import { MetaTag, V2Button } from "../primitives";
import { GroupLabel } from "../settings/parts";

interface DoctorCheck {
	id: string;
	label: string;
	version: string | null;
	ready: boolean;
}

interface DoctorGroup {
	key: "groupPkg" | "groupRuntime" | "groupPipeline" | "groupScheduler";
	items: DoctorCheck[];
}

function findLocalTool(env: HostEnvironment | null, ids: readonly string[]): string | null {
	if (!env) return null;
	for (const id of ids) {
		const hit = env.tools.find((tool) => tool.id.toLowerCase() === id.toLowerCase() && tool.version);
		if (hit?.version) return hit.version;
	}
	return null;
}

function findRemoteCap(
	host: ComputeHost,
	names: readonly string[],
): { ready: boolean; version: string | null } {
	for (const name of names) {
		const hit = host.capabilities.find(
			(cap) => cap.available && cap.name.toLowerCase().includes(name.toLowerCase()),
		);
		if (hit) return { ready: true, version: hit.version ?? null };
	}
	return { ready: false, version: null };
}

function buildLocalGroups(env: HostEnvironment | null): DoctorGroup[] {
	const check = (id: string, label: string, keys: readonly string[]): DoctorCheck => {
		const version = findLocalTool(env, keys);
		return { id, label, version, ready: Boolean(version) };
	};
	return [
		{
			key: "groupPkg",
			items: [check("uv", "uv", ["uv"]), check("conda", "micromamba / conda", ["micromamba", "conda"])],
		},
		{
			key: "groupRuntime",
			items: [check("python", "Python 3", ["python"]), check("r", "R (Rscript)", ["Rscript", "R"])],
		},
		{
			key: "groupPipeline",
			items: [
				check("container", "Docker / Apptainer", ["apptainer", "singularity", "docker"]),
				check("pipeline", "Nextflow / Snakemake", ["nextflow", "snakemake"]),
			],
		},
		{
			key: "groupScheduler",
			items: [check("slurm", "Slurm", ["slurm"]), check("pbs", "PBS / Torque", ["pbs"])],
		},
	];
}

function buildRemoteGroups(host: ComputeHost): DoctorGroup[] {
	const check = (id: string, label: string, keys: readonly string[]): DoctorCheck => {
		const res = findRemoteCap(host, keys);
		return { id, label, version: res.version, ready: res.ready };
	};
	return [
		{
			key: "groupPkg",
			items: [check("uv", "uv", ["uv"]), check("conda", "micromamba / conda", ["micromamba", "conda"])],
		},
		{
			key: "groupRuntime",
			items: [check("python", "Python 3", ["python"]), check("r", "R (Rscript)", ["rscript", "r"])],
		},
		{
			key: "groupPipeline",
			items: [
				check("container", "Docker / Apptainer", ["apptainer", "singularity", "docker"]),
				check("pipeline", "Nextflow / Snakemake", ["nextflow", "snakemake"]),
			],
		},
		{
			key: "groupScheduler",
			items: [check("slurm", "Slurm", ["slurm", "sbatch"]), check("pbs", "PBS / Torque", ["pbs", "qsub"])],
		},
	];
}

export interface EnvironmentDoctorCardProps {
	mode: "local" | "remote";
	env?: HostEnvironment | null;
	host?: ComputeHost;
	loading?: boolean;
	onRefresh: () => void;
}

async function runBioEnvBootstrap(
	manager: "uv" | "micromamba",
	t: ReturnType<typeof useT>,
	onRefresh: () => void,
): Promise<void> {
	const envName = "bio-core";
	const confirmed = await askConfirm({
		title: t("panel.compute.v2.doctor.bootstrapConfirmTitle", { name: envName }),
		body: t("panel.compute.v2.doctor.bootstrapConfirmBody", { name: envName, manager }),
		confirmLabel: t("panel.compute.v2.doctor.bootstrapConfirmOk"),
	});
	if (!confirmed) return;
	const pi = getPi();
	if (typeof pi.bootstrapBioEnv !== "function") {
		pushToast("error", "panel.compute.v2.doctor.bootstrapFailed", "bootstrapBioEnv IPC unavailable");
		return;
	}
	const result = await pi.bootstrapBioEnv({ envName, manager });
	if (result.ok) {
		pushToast("info", "panel.compute.v2.doctor.bootstrapSuccess", result.envPath);
		onRefresh();
	} else {
		pushToast("error", "panel.compute.v2.doctor.bootstrapFailed", result.message);
	}
}

function DoctorEnvFooter({
	droneEnvs,
	preferredManager,
	bootstrapping,
	onBootstrap,
}: {
	droneEnvs: readonly string[];
	preferredManager: "uv" | "micromamba" | null;
	bootstrapping: boolean;
	onBootstrap: () => void;
}) {
	const t = useT();
	return (
		<div className="v2-doc-envs">
			<div className="v2-doc-env-list">
				<span className="v2-host-mono">{t("panel.compute.v2.doctor.envsLabel")}:</span>
				{droneEnvs.length > 0 ? (
					droneEnvs.map((name) => <MetaTag key={name}>{name}</MetaTag>)
				) : (
					<span>{t("panel.compute.v2.doctor.noEnvs")}</span>
				)}
			</div>
			<div className="v2-doc-actions">
				<V2Button
					size="sm"
					variant="secondary"
					disabled={!preferredManager || bootstrapping}
					title={preferredManager ? undefined : t("panel.compute.v2.doctor.bootstrapNeedManager")}
					onClick={onBootstrap}
					data-testid="v2-env-bootstrap-btn"
				>
					{bootstrapping
						? t("panel.compute.v2.doctor.bootstrapping")
						: t("panel.compute.v2.doctor.bootstrapBtn")}
				</V2Button>
			</div>
		</div>
	);
}

/** 生信环境与工具链一键体检面板：展示底座就绪度与 ~/.drone/envs/ 隔离微环境，并支持受控一键初始化。 */
export function EnvironmentDoctorCard({
	mode,
	env = null,
	host,
	loading = false,
	onRefresh,
}: EnvironmentDoctorCardProps) {
	const t = useT();
	const [bootstrapping, setBootstrapping] = useState(false);
	const groups = mode === "local" ? buildLocalGroups(env) : host ? buildRemoteGroups(host) : [];
	const allChecks = groups.flatMap((group) => group.items);
	const readyCount = allChecks.filter((item) => item.ready).length;
	const droneEnvs = mode === "local" ? (env?.droneEnvs ?? []) : [];
	const preferredManager: "uv" | "micromamba" | null = findLocalTool(env, ["uv"])
		? "uv"
		: findLocalTool(env, ["micromamba"])
			? "micromamba"
			: null;

	const handleBootstrap = async () => {
		if (!preferredManager || bootstrapping) return;
		setBootstrapping(true);
		try {
			await runBioEnvBootstrap(preferredManager, t, onRefresh);
		} catch (error) {
			pushToast(
				"error",
				"panel.compute.v2.doctor.bootstrapFailed",
				error instanceof Error ? error.message : String(error),
			);
		} finally {
			setBootstrapping(false);
		}
	};

	const showSkeleton =
		loading &&
		((mode === "local" && !env) || (mode === "remote" && (!host || host.capabilities.length === 0)));

	return (
		<section data-testid="v2-env-doctor" aria-busy={showSkeleton || undefined}>
			<GroupLabel>
				<span className="v2-doc-head">
					<span>{t("panel.compute.v2.doctor.title")}</span>
					<span className="v2-doc-summary">
						<span className="v2-host-mono">
							{showSkeleton
								? t("panel.compute.v2.probing")
								: t("panel.compute.v2.doctor.readySummary", { ready: readyCount, total: allChecks.length })}
						</span>
						<V2Button size="sm" variant="secondary" disabled={loading} onClick={onRefresh}>
							{t("panel.compute.v2.doctor.recheck")}
						</V2Button>
					</span>
				</span>
			</GroupLabel>
			{showSkeleton ? (
				<div className="v2-doc-grid" data-testid="v2-doc-skeleton" aria-hidden="true">
					{[0, 1, 2, 3].map((idx) => (
						<div key={idx} className="v2-doc-group v2-host-skel-card">
							<span className="v2-host-skel-bar is-short" />
							<span className="v2-host-skel-bar is-detail" />
							<span className="v2-host-skel-bar is-detail" />
						</div>
					))}
				</div>
			) : (
				<div className="v2-doc-grid">
					{groups.map((group) => (
						<div key={group.key} className="v2-doc-group">
							<div className="v2-doc-group-title">{t(`panel.compute.v2.doctor.${group.key}`)}</div>
							{group.items.map((item) => (
								<div key={item.id} className="v2-doc-item" data-testid={`v2-doc-item-${item.id}`}>
									<span className="v2-doc-item-name">
										<span className={`v2-host-dot is-${item.ready ? "ok" : "idle"}`} aria-hidden="true" />
										<span>{item.label}</span>
									</span>
									<span className={`v2-doc-item-ver v2-host-mono${item.ready ? "" : " is-missing"}`}>
										{item.version ??
											(item.ready
												? t("panel.compute.v2.doctor.ready")
												: t("panel.compute.v2.doctor.missing"))}
									</span>
								</div>
							))}
						</div>
					))}
				</div>
			)}
			{mode === "local" ? (
				<DoctorEnvFooter
					droneEnvs={droneEnvs}
					preferredManager={preferredManager}
					bootstrapping={bootstrapping}
					onBootstrap={() => void handleBootstrap()}
				/>
			) : (
				<p className="v2-host-note">{t("panel.compute.v2.doctor.remoteHint")}</p>
			)}
		</section>
	);
}
