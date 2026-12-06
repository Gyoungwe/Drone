import type { ComputeSshConfigHost } from "@drone/shared";
import { PlusIcon } from "../../components/icons";
import { useT } from "../../i18n";
import { V2Button } from "../primitives";
import { ResizableRail } from "../shell/ResizableRail";
import type { HostTone } from "./host-model";

export interface RailHost {
	id: string;
	name: string;
	kindLabel: string;
	tone: HostTone;
	/** 右下角等宽小字：运行中作业数 / 延迟 / 本机 */
	meta: string;
}

function RailItem({ host, active, onSelect }: { host: RailHost; active: boolean; onSelect: () => void }) {
	return (
		<button
			type="button"
			className={`v2-bot-item v2-host-item${active ? " is-active" : ""}`}
			aria-current={active ? "page" : undefined}
			onClick={onSelect}
			data-testid="v2-host-item"
		>
			<span className="v2-bot-item-text">
				<span className="v2-host-item-name">
					<span className={`v2-host-dot is-${host.tone}`} aria-hidden="true" />
					<span className="truncate">{host.name}</span>
				</span>
				<span className="v2-host-item-meta">
					<span className="truncate">{host.kindLabel}</span>
					<span className="v2-host-mono">{host.meta}</span>
				</span>
			</span>
		</button>
	);
}

function RailGroup({
	label,
	hosts,
	selectedId,
	onSelect,
	empty,
}: {
	label: string;
	hosts: RailHost[];
	selectedId: string;
	onSelect: (id: string) => void;
	empty?: string;
}) {
	return (
		<section className="v2-bot-group">
			<div className="v2-bot-group-label">
				<span>{label}</span>
				<span className="tabular-nums">{hosts.length}</span>
			</div>
			{hosts.length ? (
				hosts.map((host) => (
					<RailItem
						key={host.id}
						host={host}
						active={host.id === selectedId}
						onSelect={() => onSelect(host.id)}
					/>
				))
			) : (
				<p className="v2-bot-empty">{empty}</p>
			)}
		</section>
	);
}

function SshDiscoveredGroup({
	entries,
	adoptingAlias,
	onAdopt,
}: {
	entries: readonly ComputeSshConfigHost[];
	adoptingAlias: string | null;
	onAdopt: (entry: ComputeSshConfigHost) => void;
}) {
	const t = useT();
	if (!entries.length) return null;
	return (
		<section className="v2-bot-group" data-testid="v2-host-ssh-discovered">
			<div className="v2-bot-group-label">
				<span>{t("panel.compute.v2.sshDiscoveredGroup")}</span>
				<span className="tabular-nums">{entries.length}</span>
			</div>
			{entries.map((entry) => {
				const busy = adoptingAlias === entry.alias;
				const target = `${entry.user ? `${entry.user}@` : ""}${entry.hostname ?? entry.alias}`;
				return (
					<div key={entry.alias} className="v2-host-discovered-item" data-testid="v2-host-discovered-item">
						<div className="v2-bot-item-text">
							<span className="v2-host-item-name">
								<span className="v2-host-dot is-idle" aria-hidden="true" />
								<span className="truncate">{entry.alias}</span>
							</span>
							<span className="v2-host-item-meta">
								<span className="truncate v2-host-mono">{target}</span>
							</span>
						</div>
						<V2Button
							size="xs"
							className="is-adopt"
							disabled={adoptingAlias !== null}
							onClick={() => onAdopt(entry)}
						>
							{busy ? t("panel.compute.v2.sshAdopting") : t("panel.compute.v2.sshAdoptAndProbe")}
						</V2Button>
					</div>
				);
			})}
		</section>
	);
}

/**
 * 主机页左栏（与 Bot 设置页同一套左栏模板 v2-bot-rail）：标题 + 添加，本地节点 / 远程服务器与集群 / SSH 配置已发现三组，
 * 底部等宽小字汇总在线数与运行中作业。
 */
export function HostRail({
	local,
	remote,
	discovered = [],
	adoptingAlias = null,
	selectedId,
	runningJobs,
	onSelect,
	onAdd,
	onAdoptSsh,
}: {
	local: RailHost[];
	remote: RailHost[];
	discovered?: readonly ComputeSshConfigHost[];
	adoptingAlias?: string | null;
	selectedId: string;
	runningJobs: number;
	onSelect: (id: string) => void;
	onAdd: () => void;
	onAdoptSsh?: (entry: ComputeSshConfigHost) => void;
}) {
	const t = useT();
	const all = [...local, ...remote];
	const online = all.filter((host) => host.tone === "ok" || host.tone === "warn").length;
	return (
		<ResizableRail
			storageKey="drone.v2.rail.hosts"
			defaultWidth={232}
			min={180}
			max={380}
			testId="v2-host-rail-resizer"
		>
			<nav className="v2-bot-rail" aria-label={t("panel.compute.v2.title")}>
				<div className="v2-bot-rail-head">
					<div>
						<div className="v2-bot-rail-title">{t("panel.compute.v2.title")}</div>
						<div className="v2-bot-rail-sub">{t("panel.compute.v2.subtitle")}</div>
					</div>
					<V2Button size="xs" onClick={onAdd} data-testid="v2-host-add">
						<PlusIcon size={12} />
						{t("panel.compute.v2.add")}
					</V2Button>
				</div>
				<RailGroup
					label={t("panel.compute.v2.localGroup")}
					hosts={local}
					selectedId={selectedId}
					onSelect={onSelect}
				/>
				<RailGroup
					label={t("panel.compute.v2.remoteGroup")}
					hosts={remote}
					selectedId={selectedId}
					onSelect={onSelect}
					empty={t("panel.compute.v2.emptyRemote")}
				/>
				{onAdoptSsh && (
					<SshDiscoveredGroup entries={discovered} adoptingAlias={adoptingAlias} onAdopt={onAdoptSsh} />
				)}
				<div className="v2-bot-rail-foot tabular-nums">
					{t("panel.compute.v2.footer", { online, total: all.length, running: runningJobs })}
				</div>
			</nav>
		</ResizableRail>
	);
}
