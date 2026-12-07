import { type ComputeHost, type ComputeJob, formatBytes, type HostEnvironment } from "@drone/shared";
import type { ReactNode } from "react";
import { useT } from "../../i18n";
import { MetaTag, StatusChip, V2Button } from "../primitives";
import { GroupLabel, StreamBar } from "../settings/parts";
import { EnvironmentDoctorCard } from "./EnvironmentDoctorCard";
import { HostJobs } from "./HostJobs";
import {
	endpointLine,
	type Gauge,
	gaugeTone,
	type HostTone,
	hostTone,
	localGauges,
	resourceLine,
	toolLine,
} from "./host-model";

const CHIP_TONE = { ok: "ok", warn: "warn", err: "err", working: "working", idle: "idle" } as const;

function HostHeader({
	name,
	tone,
	kindLabel,
	line,
	probing,
	probeLabel,
	onProbe,
}: {
	name: string;
	tone: HostTone;
	kindLabel: string;
	line: string;
	probing: boolean;
	probeLabel?: string;
	onProbe: () => void;
}) {
	const t = useT();
	return (
		<>
			<header className="v2-bot-head v2-host-head">
				<div className="min-w-0 flex-1">
					<div className="v2-bot-name">
						<span className="truncate">{name}</span>
						<StatusChip tone={CHIP_TONE[tone]}>{t(`panel.compute.v2.status.${tone}`)}</StatusChip>
						<MetaTag>{kindLabel}</MetaTag>
					</div>
					<div className="v2-host-endpoint v2-host-mono">{line}</div>
				</div>
				<V2Button size="sm" variant="secondary" disabled={probing} onClick={onProbe}>
					{probing ? t("panel.compute.v2.probing") : (probeLabel ?? t("panel.compute.v2.probe"))}
				</V2Button>
			</header>
			<StreamBar active={probing} />
		</>
	);
}

/** 1px 细线负载条：标题 + 等宽百分比 / 3px 条 / 说明；工作区存储（disk）占满整行 */
function HairlineGauge({ gauge }: { gauge: Gauge }) {
	const t = useT();
	return (
		<div
			className={`v2-host-gauge${gauge.key === "disk" ? " is-wide" : ""}`}
			data-gauge={gauge.key}
			data-testid="v2-host-gauge"
		>
			<div className="v2-host-gauge-head">
				<span>{t(`panel.compute.v2.gauge.${gauge.key}`)}</span>
				<span className="v2-host-mono">{gauge.pct == null ? "—" : `${gauge.pct}%`}</span>
			</div>
			<div className="v2-host-gauge-rail">
				<span className={`is-${gaugeTone(gauge.pct)}`} style={{ width: `${gauge.pct ?? 0}%` }} />
			</div>
			<div className="v2-host-gauge-detail">{gauge.detail}</div>
		</div>
	);
}

/** 本地资源检测中的骨架占位（CPU、内存各半宽，工作区存储满宽） */
function GaugesSkeleton() {
	return (
		<>
			{(["cpu", "memory", "disk"] as const).map((key) => (
				<div
					key={key}
					className={`v2-host-gauge v2-host-skel-card${key === "disk" ? " is-wide" : ""}`}
					aria-hidden="true"
					data-testid="v2-host-gauge-skeleton"
				>
					<div className="v2-host-gauge-head">
						<span className="v2-host-skel-bar is-short" />
						<span className="v2-host-skel-bar is-pct" />
					</div>
					<div className="v2-host-gauge-rail">
						<span className="v2-host-skel-rail" />
					</div>
					<span className="v2-host-skel-bar is-detail" />
				</div>
			))}
		</>
	);
}

/** 环境与挂载路径：左标签、右等宽值，细线分隔 */
function EnvRows({ rows }: { rows: [string, ReactNode][] }) {
	const t = useT();
	return (
		<>
			<GroupLabel>{t("panel.compute.v2.envTitle")}</GroupLabel>
			<div className="v2-host-env">
				{rows.map(([label, value]) => (
					<div key={label} className="v2-host-env-row">
						<span>{label}</span>
						<span className="v2-host-mono">{value || t("panel.compute.v2.notProbed")}</span>
					</div>
				))}
			</div>
		</>
	);
}

export function LocalDetail({
	env,
	loading,
	jobs,
	selectedJobId,
	onSelectJob,
	onRefreshJobs,
	onProbe,
}: {
	env: HostEnvironment | null;
	loading: boolean;
	jobs: ComputeJob[];
	selectedJobId?: string | null;
	onSelectJob?: (jobId: string | null) => void;
	onRefreshJobs?: () => void;
	onProbe: () => void;
}) {
	const t = useT();
	const tone: HostTone = loading ? "working" : env ? "ok" : "err";
	const tools = env?.tools.filter((tool) => tool.version).map((tool) => `${tool.label} ${tool.version}`);
	return (
		<div className="v2-bot-col" data-testid="v2-host-detail">
			<HostHeader
				name={env?.hostname ?? t("panel.compute.v2.thisMachine")}
				tone={tone}
				kindLabel={t("panel.compute.v2.localKind")}
				line={env ? `localhost · ${env.os} (${env.arch})` : "localhost"}
				probing={loading}
				onProbe={onProbe}
			/>
			<GroupLabel>{t("panel.compute.v2.loadTitle")}</GroupLabel>
			<div className="v2-host-gauges" aria-busy={loading && !env ? true : undefined}>
				{env
					? localGauges(env, t("panel.compute.v2.cores", { cores: env.cpu.cores })).map((gauge) => (
							<HairlineGauge key={gauge.key} gauge={gauge} />
						))
					: loading && <GaugesSkeleton />}
			</div>
			<EnvRows
				rows={[
					[
						t("panel.compute.v2.hardware"),
						env &&
							`${env.cpu.model} · ${t("panel.compute.v2.cores", { cores: env.cpu.cores })} · ${formatBytes(env.memory.totalBytes)}`,
					],
					[t("panel.compute.v2.software"), tools?.join(" · ")],
					[t("panel.compute.v2.workspace"), env?.disk?.path],
				]}
			/>
			<EnvironmentDoctorCard mode="local" env={env} loading={loading} onRefresh={onProbe} />
			<HostJobs
				jobs={jobs}
				selectedJobId={selectedJobId}
				onSelectJob={onSelectJob}
				onRefreshJobs={onRefreshJobs}
			/>
		</div>
	);
}

export function RemoteDetail({
	host,
	probing,
	jobs,
	selectedJobId,
	onSelectJob,
	onRefreshJobs,
	onProbe,
	onRemove,
}: {
	host: ComputeHost;
	probing: boolean;
	jobs: ComputeJob[];
	selectedJobId?: string | null;
	onSelectJob?: (jobId: string | null) => void;
	onRefreshJobs?: () => void;
	onProbe: () => void;
	onRemove: () => void;
}) {
	const t = useT();
	const tone: HostTone = probing ? "working" : hostTone(host.health.status);
	const latency = host.health.latencyMs;
	const line = `${endpointLine(host)}${latency != null ? ` · ${t("panel.compute.v2.latency", { ms: Math.round(latency) })}` : ""}`;
	const kindLabel =
		host.kind === "scheduler" ? t("panel.compute.v2.schedulerKind") : t("panel.compute.v2.sshKind");
	const envRows: [string, ReactNode][] = [
		[t("panel.compute.v2.hardware"), resourceLine(host)],
		[t("panel.compute.v2.software"), toolLine(host)],
		[t("panel.compute.v2.workspace"), host.workspaceRoot],
		[t("panel.compute.v2.system"), [host.platform, host.arch].filter(Boolean).join(" · ")],
		...(host.health.status !== "offline" && host.health.details
			? ([[t("panel.compute.v2.probeDetails"), host.health.details]] as [string, ReactNode][])
			: []),
		[t("panel.compute.v2.lastCheck"), host.health.checkedAt?.replace("T", " ").slice(0, 16)],
	];
	return (
		<div className="v2-bot-col" data-testid="v2-host-detail">
			<HostHeader
				name={host.displayName}
				tone={tone}
				kindLabel={kindLabel}
				line={line}
				probing={probing}
				probeLabel={host.kind === "ssh" ? t("panel.compute.v2.sshProbeRefresh") : undefined}
				onProbe={onProbe}
			/>
			{host.health.status === "offline" && host.health.details && (
				<div className="v2-host-problem">
					<span>{t("panel.compute.v2.probeProblem")}</span>
					<p>{host.health.details}</p>
				</div>
			)}
			<GroupLabel>{t("panel.compute.v2.loadTitle")}</GroupLabel>
			<p className="v2-host-note">
				{host.kind === "ssh" ? t("panel.compute.v2.sshPureMode") : t("panel.compute.v2.loadLocalOnly")}
			</p>
			<EnvRows rows={envRows} />
			<EnvironmentDoctorCard mode="remote" host={host} loading={probing} onRefresh={onProbe} />
			<HostJobs
				jobs={jobs}
				host={host}
				selectedJobId={selectedJobId}
				onSelectJob={onSelectJob}
				onRefreshJobs={onRefreshJobs}
			/>
			<div className="v2-host-remove">
				<span>{t("panel.compute.v2.removeHint")}</span>
				<V2Button size="sm" variant="destructive" onClick={onRemove}>
					{t("panel.compute.v2.remove")}
				</V2Button>
			</div>
		</div>
	);
}
