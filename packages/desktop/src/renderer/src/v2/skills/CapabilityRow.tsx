import { useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { MetaTag, V2Button } from "../primitives";
import { BriefEditor } from "./BriefEditor";
import { BuiltinPackButtons } from "./builtin-skill-repos";
import {
	BotStrip,
	DeleteButton,
	McpToggleButton,
	RepoJumpButton,
	RepoUpdateButtons,
	type RowEnv,
	SkillUpdateButton,
} from "./CapabilityRowActions";
import { type CapItem, formatRepoDisplay } from "./capability-items";
import { NpmUpdateButtons } from "./NpmUpdateButtons";
import { openBot } from "./skill-actions";

export { BotStrip, DeleteButton, McpToggleButton, RepoUpdateButtons, type RowEnv, SkillUpdateButton };

const NOTE_KEYS = {
	builtin: "skillsConnections.v2.pluginBuiltin",
	webdav: "skillsConnections.v2.webdavFollows",
	repo: "skillsConnections.v2.repoNote",
} as const;

function InlineDrawer({ item, env }: { item: CapItem; env: RowEnv }) {
	const t = useT();
	const mainKey = env.rows.find((row) => row.bot.main)?.key;
	const { config } = item;
	const domainDisplay = item.domainLabel || item.domain;
	return (
		<div className="v2-cap-drawer" data-testid="v2-cap-drawer">
			{item.briefInput && (
				<BriefEditor key={item.brief ?? ""} input={item.briefInput} original={item.description} />
			)}
			{(domainDisplay || item.domainSource) && (
				<div className="v2-cap-note" data-testid={`v2-cap-domain-detail-${item.id}`}>
					{domainDisplay && <span>{domainDisplay}</span>}
					{domainDisplay && item.domainSource ? " · " : ""}
					{item.domainSource && <span>{t(`skillsConnections.v2.domainSource.${item.domainSource}`)}</span>}
				</div>
			)}
			{item.address && (
				<input
					className="v2-cap-field"
					readOnly
					value={item.address}
					aria-label={t("skillsConnections.v2.fieldAddress")}
				/>
			)}
			<div className="v2-cap-drawer-foot">
				<div className="v2-cap-drawer-left">
					<McpToggleButton item={item} env={env} />
					<DeleteButton item={item} env={env} />
					{mainKey && (
						<V2Button size="sm" onClick={() => openBot(mainKey)}>
							{t("skillsConnections.v2.gotoBot")}
						</V2Button>
					)}
				</div>
				{item.category === "mcp" && (
					<V2Button size="sm" onClick={() => void getPi().openMcpConfig(env.cwd ?? undefined)}>
						{t("skillsConnections.v2.openConfigFile")}
					</V2Button>
				)}
				{config && (
					<V2Button size="sm" variant="primary" onClick={() => env.onConfig(config)}>
						{t("skillsConnections.v2.openSettings")}
					</V2Button>
				)}
			</div>
		</div>
	);
}

function RowOriginBadge({ item }: { item: CapItem }) {
	const t = useT();
	const repoUrl = item.repoUrl;
	if (repoUrl) {
		return (
			<button
				type="button"
				className="v2-cap-origin-link"
				title={t("skillsConnections.v2.jumpRepo", { url: repoUrl })}
				data-testid={`v2-cap-origin-${item.id}`}
				onClick={() => void getPi().openResourceExternal(repoUrl)}
			>
				{formatRepoDisplay(repoUrl)} ↗
			</button>
		);
	}
	if (!item.originShort) return null;
	return (
		<MetaTag title={item.originLabel} testId={`v2-cap-origin-${item.id}`}>
			{item.originShort}
		</MetaTag>
	);
}

export function CapabilityRow({ item, env }: { item: CapItem; env: RowEnv }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const selected = env.selectedId === item.id;
	const manage = open
		? t("skillsConnections.v2.collapse")
		: item.warn
			? t("skillsConnections.v2.configure")
			: t("skillsConnections.v2.manage");
	return (
		<div className={`v2-cap-item${selected ? " is-selected" : ""}`} data-testid={`v2-cap-${item.id}`}>
			<div className="v2-cap-row">
				<div className="v2-cap-main">
					<div className="v2-cap-title">
						<button
							type="button"
							className="v2-cap-title-btn"
							aria-pressed={selected}
							onClick={() => env.onSelect?.(item)}
						>
							<span className="v2-cap-name">{item.name}</span>
							<span className="v2-cap-type">{item.type}</span>
							{item.warn && (
								<span className="v2-cap-warn">
									<span className="v2-cap-dot" aria-hidden="true" />
									{t(item.warn)}
								</span>
							)}
						</button>
						<RowOriginBadge item={item} />
						{(item.domainLabel || item.domain) && (
							<MetaTag
								title={
									item.domainSource ? t(`skillsConnections.v2.domainSource.${item.domainSource}`) : undefined
								}
								testId={`v2-cap-domain-${item.id}`}
							>
								{item.domainLabel || item.domain}
							</MetaTag>
						)}
					</div>
					{(item.brief || item.description) && (
						<button
							type="button"
							className="v2-cap-desc v2-cap-desc-btn"
							title={item.description}
							onClick={() => env.onSelect?.(item)}
						>
							{item.brief ?? item.description}
						</button>
					)}
				</div>
				<div className="v2-cap-actions">
					{item.assign ? (
						<BotStrip item={item} assign={item.assign} env={env} />
					) : (
						<>
							{item.noStrip && <span className="v2-cap-note">{t(NOTE_KEYS[item.noStrip])}</span>}
							{item.repoUrl && <RepoJumpButton item={item} />}
						</>
					)}
					{item.repoId && <RepoUpdateButtons item={item} env={env} />}
					{item.builtinPack && <BuiltinPackButtons pack={item.builtinPack} />}
					<NpmUpdateButtons item={item} env={env} />
					<SkillUpdateButton item={item} env={env} compact />
					<McpToggleButton item={item} env={env} />
					{!item.builtinPack && <DeleteButton item={item} env={env} compact />}
					<V2Button size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
						{manage}
					</V2Button>
				</div>
			</div>
			{open && <InlineDrawer item={item} env={env} />}
		</div>
	);
}
