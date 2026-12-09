import {
	basenameOf,
	type ComputeHost,
	type ItemRecord,
	type ProjectSpaceItem,
	type VaultOverviewView,
} from "@drone/shared";
import { useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import type { SidebarProjectGroupData } from "../../components/workbench/SidebarSessions";
import { useT } from "../../i18n";
import { type ChipTone, MetaTag, StatusChip } from "../primitives";
import { ProjectSideToc } from "./ProjectSessionOutline";
import { fileActionIn } from "./project-space-actions";
import { useProjectTrustState } from "./use-project-files";
import { useProjectMeta } from "./use-project-meta";
import { useProjectDeliveries } from "./use-projects-view";

function isVaultOverview(value: unknown): value is VaultOverviewView {
	return Boolean(value && typeof value === "object" && "state" in value);
}

function matchesProject(item: ItemRecord, group: SidebarProjectGroupData): boolean {
	if (item.projectId === group.cwd || item.projectId === group.label) return true;
	const ids = new Set(group.sessions.map((s) => s.sessionId));
	return item.linkedSessions.some((id) => ids.has(id));
}

function useProjectItems(group: SidebarProjectGroupData) {
	const [items, setItems] = useState<ItemRecord[]>([]);
	useEffect(() => {
		let live = true;
		const pi = getPi();
		if (typeof pi.listItems !== "function") {
			setItems([]);
			return;
		}
		pi.listItems({ status: ["in_progress", "waiting", "needs_you"], limit: 30 })
			.then((all) => {
				if (live) setItems(all.filter((item) => matchesProject(item, group)));
			})
			.catch(() => {
				if (live) setItems([]);
			});
		return () => {
			live = false;
		};
	}, [group]);
	return items;
}

function useProjectVault(cwd: string) {
	const [vault, setVault] = useState<VaultOverviewView | null>(null);
	useEffect(() => {
		let live = true;
		const pi = getPi();
		if (typeof pi.knowledgeRead !== "function") {
			setVault(null);
			return;
		}
		pi.knowledgeRead({ query: "overview", cwd })
			.then((res) => {
				if (live) setVault(isVaultOverview(res) ? res : null);
			})
			.catch(() => {
				if (live) setVault(null);
			});
		return () => {
			live = false;
		};
	}, [cwd]);
	return vault;
}

function hostLabel(hosts: ComputeHost[], id: string | undefined, t: ReturnType<typeof useT>): string {
	const host = id ? hosts.find((h) => h.id === id) : undefined;
	if (!host) return t("workbench.v2Projects.noHost");
	return host.kind === "local" ? t("workbench.v2Projects.thisMachine") : host.displayName;
}

function trustLabel(trusted: boolean | undefined, daily: boolean, t: ReturnType<typeof useT>): string {
	if (daily) return t("workbench.v2Projects.trusted");
	if (trusted === true) return t("workbench.v2Projects.trusted");
	if (trusted === false) return t("workbench.v2Projects.untrusted");
	return t("workbench.v2Projects.trustUnknown");
}

interface SideItemEntry {
	id: string;
	title: string;
	status: "todo" | "in_progress" | "waiting" | "needs_you" | "done" | "cancelled";
	doneMeans?: string;
	source: "user" | "agent";
}

function mergeSideItems(
	projectItems: readonly ProjectSpaceItem[] | undefined,
	agentItems: readonly ItemRecord[],
	daily: boolean,
): SideItemEntry[] {
	const openUser = daily
		? []
		: (projectItems ?? [])
				.filter((item) => item.status !== "done")
				.sort((a, b) => (a.status === "in_progress" ? 0 : 1) - (b.status === "in_progress" ? 0 : 1))
				.map<SideItemEntry>((item) => ({
					id: `user:${item.id}`,
					title: item.title,
					status: item.status,
					doneMeans: item.doneMeans,
					source: "user",
				}));
	const agentEntries = agentItems.map<SideItemEntry>((item) => ({
		id: `agent:${item.id}`,
		title: item.title,
		status: item.status,
		doneMeans: item.doneMeans,
		source: "agent",
	}));
	return [...openUser, ...agentEntries];
}

/**
 * 项目空间宽屏右侧辅助栏：顶置会话目录，其下进行中事项、近期交付产物、默认算力与知识库 Vault 状态。
 */
export function ProjectSidePane({ group, hosts }: { group: SidebarProjectGroupData; hosts: ComputeHost[] }) {
	const t = useT();
	const agentItems = useProjectItems(group);
	const deliveries = useProjectDeliveries(group.sessions.map((s) => s.sessionId));
	const meta = useProjectMeta(group.cwd);
	const trust = useProjectTrustState(group.cwd, group.daily);
	const vault = useProjectVault(group.cwd);
	const items = useMemo(
		() => mergeSideItems(meta.items, agentItems, group.daily),
		[meta.items, agentItems, group.daily],
	);
	const vaultText =
		vault?.state === "bound" && vault.binding
			? t("workbench.v2Projects.sideVaultBound", {
					label: vault.binding.label,
					count: vault.index?.noteCount ?? 0,
				})
			: t("workbench.v2Projects.sideVaultUnbound");

	return (
		<div className="v2-side-pane" data-testid="v2-project-side-pane">
			{group.sessions.length > 0 && <ProjectSideToc sessions={group.sessions} />}

			<section className="v2-side-section" data-testid="v2-project-side-items">
				<div className="v2-side-head">
					<span>{t("workbench.v2Projects.sideItems")}</span>
					<span className="v2-side-count">{items.length}</span>
				</div>
				{items.length > 0 ? (
					<ul className="v2-side-list">
						{items.slice(0, 6).map((item) => (
							<li key={item.id} className="v2-side-row">
								<div className="v2-side-row-top">
									<span className="v2-side-row-title" title={item.title}>
										{item.title}
									</span>
									<MetaTag>
										{t(
											item.source === "user"
												? "workbench.v2Projects.sideItemSourceUser"
												: "workbench.v2Projects.sideItemSourceAgent",
										)}
									</MetaTag>
									<StatusChip
										tone={
											(item.status === "done"
												? "ok"
												: item.status === "in_progress"
													? "working"
													: item.status === "needs_you"
														? "warn"
														: "idle") as ChipTone
										}
									>
										{t(`workbench.v2Projects.sideItemStatus.${item.status}`)}
									</StatusChip>
								</div>
								{item.doneMeans && (
									<p className="v2-side-row-sub" title={item.doneMeans}>
										{item.doneMeans}
									</p>
								)}
							</li>
						))}
					</ul>
				) : (
					<p className="v2-side-empty">{t("workbench.v2Projects.sideItemsEmpty")}</p>
				)}
			</section>

			<section className="v2-side-section" data-testid="v2-project-side-deliveries">
				<div className="v2-side-head">
					<span>{t("workbench.v2Projects.sideDeliverables")}</span>
					<span className="v2-side-count">{deliveries.length}</span>
				</div>
				{deliveries.length > 0 ? (
					<ul className="v2-side-list">
						{deliveries.slice(0, 6).map((file) => (
							<li key={file.path} className="v2-side-row">
								<button
									type="button"
									className="v2-side-file-btn"
									title={file.path}
									onClick={() => fileActionIn(group.cwd, "openDefault", file.path)}
								>
									<span className="v2-side-row-title">{file.title || basenameOf(file.path)}</span>
									<span className="v2-side-row-sub">{basenameOf(file.path)}</span>
								</button>
							</li>
						))}
					</ul>
				) : (
					<p className="v2-side-empty">{t("workbench.v2Projects.sideDeliverablesEmpty")}</p>
				)}
			</section>

			<section className="v2-side-section" data-testid="v2-project-side-resources">
				<div className="v2-side-head">
					<span>{t("workbench.v2Projects.sideResources")}</span>
				</div>
				<dl className="v2-side-kv">
					<div>
						<dt>{t("workbench.v2Projects.sideHost")}</dt>
						<dd>{hostLabel(hosts, meta.defaultHost, t)}</dd>
					</div>
					<div>
						<dt>{t("workbench.v2Projects.sideTrust")}</dt>
						<dd>{trustLabel(trust.state?.trusted, group.daily, t)}</dd>
					</div>
					<div>
						<dt>{t("workbench.v2Projects.sideVault")}</dt>
						<dd>{vaultText}</dd>
					</div>
				</dl>
			</section>
		</div>
	);
}
