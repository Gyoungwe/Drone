import { localResourceHref } from "@drone/shared";
import { useState } from "react";
import { useT } from "../../i18n";
import { useUiStore } from "../../stores/ui";
import { MetaTag, V2Button } from "../primitives";
import type { DeliverableGroup, DeliverableItem } from "./deliverables-model";
import "./deliverables-panel.css";

const DEFAULT_VISIBLE = 4;

function openDeliverable(item: DeliverableItem): void {
	const href = localResourceHref(item.file.path) ?? item.file.path;
	useUiStore.getState().openResourcePreview({ href, label: item.file.title });
}

function ArtifactButton({
	item,
	label,
	latest = false,
}: {
	item: DeliverableItem;
	label: string;
	latest?: boolean;
}) {
	const t = useT();
	return (
		<V2Button
			variant="ghost"
			size="xs"
			className="v2-deliverable-row"
			title={item.file.path}
			onClick={() => openDeliverable(item)}
		>
			<span className="v2-deliverable-name">{label}</span>
			{latest && <span className="v2-deliverable-latest">{t("message.v2.deliverables.latest")}</span>}
			{item.source === "subagent" && <MetaTag tone="accent">{t("message.v2.deliverables.subagent")}</MetaTag>}
		</V2Button>
	);
}

function DeliverableGroupRow({ group }: { group: DeliverableGroup }) {
	const t = useT();
	const latestLabel = group.latest.versionLabel
		? `${group.title} · ${group.latest.versionLabel}`
		: group.title;
	return (
		<li className="v2-deliverable-group">
			<ArtifactButton item={group.latest} label={latestLabel} latest={group.history.length > 0} />
			{group.history.length > 0 && (
				<details className="v2-deliverable-history">
					<summary>{t("message.v2.deliverables.history", { count: group.history.length })}</summary>
					<ul>
						{group.history.map((item) => (
							<li key={item.file.path}>
								<ArtifactButton
									item={item}
									label={item.versionLabel ? `${group.title} · ${item.versionLabel}` : item.file.title}
								/>
							</li>
						))}
					</ul>
				</details>
			)}
		</li>
	);
}

export function DeliverablesPanel({ groups }: { groups: readonly DeliverableGroup[] }) {
	const t = useT();
	const [showAll, setShowAll] = useState(false);
	if (groups.length === 0) return null;
	const visible = showAll ? groups : groups.slice(0, DEFAULT_VISIBLE);
	return (
		<div
			className={`v2-deliverables-list${showAll ? " is-expanded" : ""}`}
			data-testid="v2-deliverables-list"
		>
			<ul>
				{visible.map((group) => (
					<DeliverableGroupRow key={group.key} group={group} />
				))}
			</ul>
			{groups.length > DEFAULT_VISIBLE && (
				<V2Button
					variant="ghost"
					size="xs"
					className="v2-deliverables-toggle"
					aria-expanded={showAll}
					onClick={() => setShowAll((current) => !current)}
				>
					{showAll
						? t("message.v2.deliverables.hideExtra")
						: t("message.v2.deliverables.showAll", { count: groups.length })}
				</V2Button>
			)}
		</div>
	);
}
