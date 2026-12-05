import {
	type ComputeHost,
	type ComputeHostInput,
	type ComputeJob,
	type ComputeSshConfigHost,
	formatBytes,
	type HostEnvironment,
	usagePercent,
} from "@drone/shared";

/**
 * V2 主机页（负责人 ComputeView 原型）的纯逻辑：主机状态、本机负载条、作业进度与耗时、
 * 添加主机表单 → saveHost 参数。不读全局、不调接口，视图只拼这些结果。
 */

/** 左栏与详情里「本机」条目的固定 id（本机负载来自 hostEnvironment，不在主机名册里） */
export const LOCAL_HOST_ID = "local";

export type HostTone = "ok" | "warn" | "err" | "idle" | "working";

/** 连通状态 → 圆点 / 标签色：正常、受限、离线、检测中、未检测 */
export function hostTone(status: ComputeHost["health"]["status"]): HostTone {
	if (status === "healthy") return "ok";
	if (status === "degraded") return "warn";
	if (status === "offline" || status === "blocked") return "err";
	if (status === "checking") return "working";
	return "idle";
}

export interface Gauge {
	key: "cpu" | "mem" | "disk";
	/** 0..100，取不到为 null */
	pct: number | null;
	detail: string;
}

const clampPct = (value: number | null | undefined): number | null =>
	value == null || !Number.isFinite(value) ? null : Math.min(100, Math.max(0, Math.round(value)));

/** 本机三条细线负载（CPU / 内存 / 工作区磁盘）；coresLabel 是已本地化的「N 核」。本机拿不到 GPU 占用，不编造 */
export function localGauges(env: HostEnvironment, coresLabel: string): Gauge[] {
	const { memory, disk, cpu } = env;
	return [
		{ key: "cpu", pct: clampPct(cpu.loadPercent), detail: `${coresLabel} · ${cpu.model}` },
		{
			key: "mem",
			pct: clampPct(usagePercent(memory.totalBytes, memory.freeBytes)),
			detail: `${formatBytes(memory.totalBytes - memory.freeBytes)} / ${formatBytes(memory.totalBytes)}`,
		},
		{
			key: "disk",
			pct: disk ? clampPct(usagePercent(disk.totalBytes, disk.freeBytes)) : null,
			detail: disk
				? `${formatBytes(disk.totalBytes - disk.freeBytes)} / ${formatBytes(disk.totalBytes)}`
				: "",
		},
	];
}

/** 负载条颜色：≥85% 琥珀提醒，≤35% 绿色宽裕，其余墨色 */
export function gaugeTone(pct: number | null): "warn" | "ok" | "ink" {
	if (pct == null) return "ink";
	if (pct >= 85) return "warn";
	return pct <= 35 ? "ok" : "ink";
}

const ACTIVE: ReadonlySet<ComputeJob["state"]> = new Set(["running", "queued"]);

/** 某台主机的作业：进行中 / 排队在前，其余按更新时间倒序 */
export function jobsForHost(jobs: readonly ComputeJob[], hostId: string): ComputeJob[] {
	const rank = (job: ComputeJob) => (ACTIVE.has(job.state) ? 0 : 1);
	return jobs
		.filter((job) => job.hostId === hostId)
		.sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt));
}

export const isActiveJob = (job: ComputeJob) => ACTIVE.has(job.state);

/** 作业进度百分比：有任务计数才算，否则 undefined（不画假进度） */
export function jobPercent(job: ComputeJob): number | undefined {
	const total = job.progress?.totalTasks;
	if (!total) return undefined;
	return Math.min(100, Math.round(((job.progress?.completedTasks ?? 0) / total) * 100));
}

/** 耗时：开始 → 结束（进行中到现在）；没开始返回 undefined */
export function jobElapsed(job: ComputeJob, nowMs: number): string | undefined {
	if (!job.startedAt) return undefined;
	const end = job.finishedAt ? Date.parse(job.finishedAt) : nowMs;
	const seconds = Math.max(0, Math.round((end - Date.parse(job.startedAt)) / 1000));
	if (!Number.isFinite(seconds)) return undefined;
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	if (h) return `${h}h ${m}m`;
	return m ? `${m}m ${seconds % 60}s` : `${seconds}s`;
}

/** 远程主机的端点一行：user@endpoint:port（等宽显示，不含任何凭据） */
export function endpointLine(host: ComputeHost): string {
	const target = host.endpoint ?? host.alias;
	return `${host.user ? `${host.user}@` : ""}${target}${host.port ? `:${host.port}` : ""}`;
}

/** 远程主机的资源规格（核数 · 内存 · GPU · 剩余磁盘），没探测到的项不显示 */
export function resourceLine(host: ComputeHost): string {
	const res = host.resources;
	if (!res) return "";
	return [
		res.cpuCores ? `${res.cpuCores} CPU` : "",
		res.memoryBytes ? `${formatBytes(res.memoryBytes)} RAM` : "",
		res.gpuCount ? `${res.gpuCount} GPU` : "",
		res.diskFreeBytes ? `${formatBytes(res.diskFreeBytes)} free` : "",
	]
		.filter(Boolean)
		.join(" · ");
}

/** 远程主机已探测到的软件（名称 + 版本） */
export function toolLine(host: ComputeHost): string {
	return host.capabilities
		.filter((cap) => cap.available)
		.map((cap) => (cap.version ? `${cap.name} ${cap.version}` : cap.name))
		.join(" · ");
}

export interface HostForm {
	kind: "ssh" | "scheduler";
	displayName: string;
	/** 主机地址，可直接填 user@host，保存时拆开 */
	address: string;
	port: string;
	user: string;
	identityFile: string;
	workspaceRoot: string;
}

export const EMPTY_HOST_FORM: HostForm = {
	kind: "ssh",
	displayName: "",
	address: "",
	port: "22",
	user: "",
	identityFile: "",
	workspaceRoot: "",
};

const ALIAS_UNSAFE = /[^A-Za-z0-9._-]+/g;

/** 表单 → saveHost 参数；地址为空返回 null。别名由地址生成（主机名册里唯一键，只允许字母数字 . _ -） */
export function hostInputFromForm(form: HostForm): ComputeHostInput | null {
	const raw = form.address.trim();
	if (!raw) return null;
	const at = raw.lastIndexOf("@");
	const endpoint = at >= 0 ? raw.slice(at + 1) : raw;
	const user = form.user.trim() || (at >= 0 ? raw.slice(0, at) : "");
	if (!endpoint) return null;
	const alias =
		endpoint
			.replaceAll(ALIAS_UNSAFE, "-")
			.replaceAll(/^-+|-+$/g, "")
			.slice(0, 64) || "host";
	const port = Number(form.port);
	return {
		alias,
		displayName: form.displayName.trim() || endpoint,
		kind: form.kind,
		endpoint,
		...(Number.isInteger(port) && port >= 1 && port <= 65_535 ? { port } : {}),
		...(user ? { user } : {}),
		...(form.identityFile.trim() ? { identityFile: form.identityFile.trim() } : {}),
		...(form.workspaceRoot.trim() ? { workspaceRoot: form.workspaceRoot.trim() } : {}),
	};
}

function sanitizeSshAlias(raw: string): string {
	return (
		raw
			.replaceAll(ALIAS_UNSAFE, "-")
			.replaceAll(/^-+|-+$/g, "")
			.slice(0, 64) || "host"
	);
}

/** 筛出 `~/.ssh/config` 里尚未纳入主机名册的别名（按原始/规整 alias 与 endpoint 去重）。 */
export function unaddedSshConfigHosts(
	sshHosts: readonly ComputeSshConfigHost[],
	existing: readonly ComputeHost[],
): ComputeSshConfigHost[] {
	const aliases = new Set(existing.map((h) => h.alias.toLowerCase()));
	const endpoints = new Set(
		existing.map((h) => h.endpoint?.toLowerCase()).filter((v): v is string => Boolean(v)),
	);
	return sshHosts.filter((entry) => {
		const aliasKey = entry.alias.toLowerCase();
		const sanitizedKey = sanitizeSshAlias(entry.alias).toLowerCase();
		const hostKey = entry.hostname?.toLowerCase();
		if (aliases.has(aliasKey) || aliases.has(sanitizedKey) || endpoints.has(aliasKey)) return false;
		if (hostKey && endpoints.has(hostKey)) return false;
		return true;
	});
}

/** `~/.ssh/config` 发现条目 → saveHost 参数（只保留别名/地址/端口/用户/密钥路径）。 */
export function hostInputFromSshConfig(entry: ComputeSshConfigHost): ComputeHostInput {
	const alias = sanitizeSshAlias(entry.alias);
	return {
		alias,
		displayName: entry.alias,
		kind: "ssh",
		endpoint: entry.hostname ?? entry.alias,
		...(entry.port && Number.isInteger(entry.port) && entry.port >= 1 && entry.port <= 65_535
			? { port: entry.port }
			: {}),
		...(entry.user ? { user: entry.user } : {}),
		...(entry.identityFiles[0] ? { identityFile: entry.identityFiles[0] } : {}),
	};
}
