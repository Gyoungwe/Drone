import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { PlusIcon } from "../../components/icons";
import { useT } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import { V2Button } from "../primitives";
import { ResizableRail } from "../shell/ResizableRail";

function RailItem({ row, active, onSelect }: { row: BotRow; active: boolean; onSelect: () => void }) {
	const { bot } = row;
	return (
		<button
			type="button"
			className={`v2-bot-item${active ? " is-active" : ""}${bot.enabled ? "" : " is-off"}`}
			aria-current={active ? "page" : undefined}
			onClick={onSelect}
		>
			<BotAvatar kind={resolveBotAvatar(bot.avatar, bot.name)} size={24} source={bot.source} />
			<span className="v2-bot-item-text">
				<span className="v2-bot-item-name">
					<span className="truncate">{bot.name}</span>
					<span className={`v2-dot ${bot.enabled ? "v2-dot-ok" : ""}`} aria-hidden="true" />
				</span>
				<span className="v2-bot-item-role">{bot.description.split(/[·\n]/)[0]}</span>
			</span>
		</button>
	);
}

function RailGroup({
	label,
	rows,
	selectedKey,
	onSelect,
	empty,
}: {
	label: string;
	rows: BotRow[];
	selectedKey: string | null;
	onSelect: (key: string) => void;
	empty?: string;
}) {
	if (!rows.length && !empty) return null;
	return (
		<section className="v2-bot-group">
			<div className="v2-bot-group-label">
				<span>{label}</span>
				<span className="tabular-nums">{rows.length}</span>
			</div>
			{rows.length ? (
				rows.map((row) => (
					<RailItem
						key={row.key}
						row={row}
						active={row.key === selectedKey}
						onSelect={() => onSelect(row.key)}
					/>
				))
			) : (
				<p className="v2-bot-empty">{empty}</p>
			)}
		</section>
	);
}

/** Bot 设置左栏：内置 / 项目里带的 / 自定义三组，形象用 insect-art，启用状态用小圆点。 */
export function BotRail({
	rows,
	selectedKey,
	compact = false,
	onSelect,
	onCreate,
}: {
	rows: BotRow[];
	selectedKey: string | null;
	compact?: boolean;
	onSelect: (key: string) => void;
	onCreate: () => void;
}) {
	const t = useT();
	const builtin = rows.filter((r) => r.bot.source === "builtin" || r.bot.overridesBuiltin);
	const project = rows.filter((r) => r.bot.source === "project");
	const custom = rows.filter((r) => r.bot.source === "user" && !r.bot.overridesBuiltin);
	const enabled = rows.filter((r) => r.bot.enabled).length;
	return (
		<ResizableRail
			storageKey="drone.v2.rail.bots"
			defaultWidth={232}
			min={168}
			max={380}
			className={compact ? "is-compact-rail" : undefined}
			testId="v2-bot-rail-resizer"
		>
			<nav className={`v2-bot-rail${compact ? " is-compact" : ""}`} aria-label={t("bots.v2.title")}>
				<div className="v2-bot-rail-head">
					<div>
						<div className="v2-bot-rail-title">{t("bots.v2.title")}</div>
						<div className="v2-bot-rail-sub">{t("bots.v2.subtitle")}</div>
					</div>
					<V2Button size="xs" onClick={onCreate}>
						<PlusIcon size={12} />
						{t("bots.v2.newBot")}
					</V2Button>
				</div>
				<RailGroup
					label={t("bots.v2.builtinGroup")}
					rows={builtin}
					selectedKey={selectedKey}
					onSelect={onSelect}
				/>
				<RailGroup
					label={t("bots.v2.projectGroup")}
					rows={project}
					selectedKey={selectedKey}
					onSelect={onSelect}
				/>
				<RailGroup
					label={t("bots.v2.customGroup")}
					rows={custom}
					selectedKey={selectedKey}
					onSelect={onSelect}
					empty={t("bots.v2.emptyCustom")}
				/>
				<div className="v2-bot-rail-foot tabular-nums">
					{t("bots.v2.footer", { enabled, total: rows.length })}
				</div>
			</nav>
		</ResizableRail>
	);
}
