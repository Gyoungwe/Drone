import type { BotDetail } from "@drone/shared";
import { useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { Switch } from "../../components/ui/Switch";
import { useT } from "../../i18n";
import { type BotRow, useBotsStore } from "../../stores/bots";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { startBotSession } from "../bot-session";
import { askConfirm } from "../confirm-store";
import { MetaTag, StatusChip, V2Button } from "../primitives";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import "../settings/settings.css";
import "./bots.css";
import "./bots-responsive.css";
import { BotRail } from "./BotRail";
import { BasicsSection, MemorySection, PermissionSection, ScheduleSummary, SoulSection } from "./BotSections";
import type { BotDocTarget } from "./BotSideDocPane";
import { type BotMemory, useBotMemory } from "./BotSideMemorySection";
import { BotSidePane, type BotSoulDoc } from "./BotSidePane";
import { botEditability, createBot, restoreBuiltinBot, saveBotPatch } from "./bot-actions";
import { CapabilitySection } from "./CapabilitySection";
import { CreateBotModal, type NewBotInput } from "./CreateBotModal";
import { useBotDetail } from "./use-bot-detail";

const fail = (error: unknown) =>
	pushToast("error", "bots.v2.failed", String((error as Error)?.message ?? error));

function badgeKey(detail: BotDetail) {
	if (detail.overridesBuiltin) return "bots.v2.badgeOverride" as const;
	if (detail.source === "builtin") return "bots.v2.badgeBuiltin" as const;
	return detail.source === "project" ? ("bots.v2.badgeProject" as const) : ("bots.v2.badgeCustom" as const);
}

function DetailHeader({
	detail,
	readOnly,
	onToggle,
	onStartChat,
}: {
	detail: BotDetail;
	readOnly: boolean;
	onToggle: (on: boolean) => void;
	onStartChat: () => void;
}) {
	const t = useT();
	return (
		<header className="v2-bot-head">
			<BotAvatar kind={resolveBotAvatar(detail.avatar, detail.name)} size={54} source={detail.source} />
			<div className="min-w-0 flex-1">
				<div className="v2-bot-name">
					{detail.name}
					<MetaTag>{t(badgeKey(detail))}</MetaTag>
				</div>
				<div className="v2-bot-role">{detail.description}</div>
			</div>
			{detail.enabled && detail.state !== "invalid" && detail.state !== "conflict" && (
				<V2Button size="sm" variant="primary" onClick={onStartChat} data-testid="v2-bot-new-chat">
					{t("bots.v2.newChat")}
				</V2Button>
			)}
			{detail.main ? (
				<span className="v2-bot-switch" title={t("bots.v2.mainCannotDisable")}>
					<StatusChip tone="ok">{t("bots.v2.alwaysEnabled")}</StatusChip>
				</span>
			) : (
				<span className="v2-bot-switch">
					{detail.enabled ? t("bots.v2.enabled") : t("bots.v2.disabled")}
					<Switch
						checked={detail.enabled}
						disabled={readOnly}
						aria-label={t("bots.v2.toggleLabel")}
						onCheckedChange={onToggle}
					/>
				</span>
			)}
		</header>
	);
}

function ApproveBar({ row, onDone }: { row: BotRow; onDone: () => void }) {
	const t = useT();
	const { bot } = row;
	if (bot.approval !== "pending" || !bot.digest) return null;
	const approve = () =>
		void getPi()
			.approveBot({ id: bot.id, digest: bot.digest ?? "", ...(row.cwd ? { cwd: row.cwd } : {}) })
			.then(onDone)
			.catch(fail);
	return (
		<div className="v2-bot-approve" role="status">
			<div>
				<strong>{t("bots.v2.approveTitle")}</strong>
				<p>{t("bots.v2.approveBody")}</p>
			</div>
			<V2Button size="sm" variant="primary" onClick={approve}>
				{t("bots.v2.approveButton")}
			</V2Button>
		</div>
	);
}

function DeleteRow({ detail, onDeleted }: { detail: BotDetail; onDeleted: () => void }) {
	const t = useT();
	const remove = async () => {
		const ok = await askConfirm({
			title: t("bots.v2.deleteConfirmTitle", { name: detail.name }),
			body: t("bots.v2.deleteConfirmBody"),
			confirmLabel: t("common.delete"),
			danger: true,
		});
		if (ok && (await getPi().deleteBot(detail.id))) onDeleted();
	};
	return (
		<div className="v2-bot-delete">
			<div>
				<div className="v2-bot-delete-title">{t("bots.v2.deleteTitle")}</div>
				<div className="v2-bot-role">{t("bots.v2.deleteHint")}</div>
			</div>
			<V2Button size="sm" variant="destructive" onClick={() => void remove().catch(fail)}>
				{t("bots.v2.deleteButton")}
			</V2Button>
		</div>
	);
}

type BotDetailState = ReturnType<typeof useBotDetail>;

interface DetailPaneProps {
	row: BotRow;
	cwd: string | null;
	bot: BotDetailState;
	memory: BotMemory;
	onOpenDoc: (target: BotDocTarget) => void;
}

function DetailPane({ row, cwd, bot, memory, onOpenDoc }: DetailPaneProps) {
	const t = useT();
	const { detail, saving, save } = bot;
	const reload = () => void useBotsStore.getState().load(cwd);
	if (!detail) return <main className="v2-bot-main" />;
	const mode = botEditability(detail);
	const readOnly = mode === "read-only" || saving;
	const custom = detail.source === "user" && !detail.overridesBuiltin;
	return (
		<main className="v2-bot-main" data-testid="v2-bot-detail">
			<div className="v2-bot-col">
				<DetailHeader
					detail={detail}
					readOnly={readOnly}
					onToggle={(enabled) => void save({ enabled })}
					onStartChat={() => void startBotSession(detail.id, cwd)}
				/>
				<ApproveBar row={row} onDone={reload} />
				{mode !== "editable" && (
					<p className="v2-bot-note">
						{mode === "read-only" ? t("bots.v2.readOnlyProject") : t("bots.v2.copyHint")}
					</p>
				)}
				<BasicsSection detail={detail} readOnly={readOnly} save={(p) => void save(p)} />
				<SoulSection
					detail={detail}
					onOpen={() => onOpenDoc({ kind: "soul" })}
					onRestore={
						detail.overridesBuiltin ? () => void restoreBuiltinBot(detail, cwd).catch(fail) : undefined
					}
				/>
				<MemorySection
					detail={detail}
					cwd={cwd}
					readOnly={readOnly}
					save={(p) => void save(p)}
					memory={memory}
					onOpenMemoryDoc={(scope) => onOpenDoc({ kind: "memory-doc", scope })}
				/>
				<PermissionSection detail={detail} readOnly={readOnly} save={(p) => void save(p)} />
				<ScheduleSummary detail={detail} />
				<CapabilitySection detail={detail} readOnly={readOnly} save={(p) => void save(p)} />
				{custom && <DeleteRow detail={detail} onDeleted={reload} />}
			</div>
		</main>
	);
}

/** 右栏 soul.md 保存：返回是否成功，好让检视器切回渲染视图（内置 Bot 由 saveBotPatch 先复制成用户版）。 */
function soulDocFor(bot: BotDetailState, cwd: string | null): BotSoulDoc | null {
	const { detail, setDetail } = bot;
	if (!detail) return null;
	const save = async (prompt: string) => {
		try {
			const saved = await saveBotPatch(detail, { prompt }, cwd);
			setDetail(saved);
			useBotsStore.getState().select(saved.id);
			return true;
		} catch (error) {
			fail(error);
			return false;
		}
	};
	return { prompt: detail.prompt, readOnly: botEditability(detail) === "read-only", save };
}

/** 右栏检视目标按选中 Bot 记：换 Bot 自动回到摘要。 */
function useDocTarget(rowKey: string | null) {
	const [doc, setDoc] = useState<{ key: string | null; target: BotDocTarget | null }>({
		key: null,
		target: null,
	});
	const [memoryFocus, setMemoryFocus] = useState(0);
	return {
		target: doc.key === rowKey ? doc.target : null,
		setTarget: (target: BotDocTarget | null) => setDoc({ key: rowKey, target }),
		memoryFocus,
		focusMemory: () => {
			setDoc({ key: rowKey, target: null });
			setMemoryFocus((n) => n + 1);
		},
	};
}

function useCreateBot(cwd: string | null) {
	const [creating, setCreating] = useState(false);
	const [busy, setBusy] = useState(false);
	const create = async (input: NewBotInput) => {
		setBusy(true);
		try {
			const saved = await createBot(input, cwd);
			useBotsStore.getState().select(saved.id);
			setCreating(false);
		} catch (error) {
			fail(error);
		} finally {
			setBusy(false);
		}
	};
	return { creating, setCreating, busy, create };
}

const WIDE_SIDE_BREAKPOINT = 1320;
const NARROW_COLLAPSE_BREAKPOINT = 1260;

const readViewportWidth = () => (typeof window === "undefined" ? 0 : window.innerWidth);

function useResponsiveSideOpen(docActive: boolean) {
	const [viewportWidth, setViewportWidth] = useState(readViewportWidth);
	const [sideOpen, setSideOpen] = useState(() => {
		const w = readViewportWidth();
		return w === 0 || w >= WIDE_SIDE_BREAKPOINT;
	});
	const docActiveRef = useRef(docActive);
	docActiveRef.current = docActive;
	const prevWidthRef = useRef(viewportWidth);

	useEffect(() => {
		if (typeof window === "undefined") return;
		const onResize = () => {
			const next = window.innerWidth;
			const prev = prevWidthRef.current;
			prevWidthRef.current = next;
			setViewportWidth(next);
			if (
				next > 0 &&
				next < NARROW_COLLAPSE_BREAKPOINT &&
				(prev === 0 || prev >= NARROW_COLLAPSE_BREAKPOINT)
			) {
				if (!docActiveRef.current) setSideOpen(false);
			} else if (next >= WIDE_SIDE_BREAKPOINT && prev > 0 && prev < WIDE_SIDE_BREAKPOINT) {
				setSideOpen(true);
			}
		};
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);

	const compactRail = viewportWidth > 0 && viewportWidth < WIDE_SIDE_BREAKPOINT && sideOpen;
	return { sideOpen, setSideOpen, compactRail };
}

function useBotViewState(cwd: string | null) {
	const rows = useBotsStore((s) => s.rows);
	const selectedKey = useBotsStore((s) => s.selectedKey);
	useEffect(() => {
		void useBotsStore.getState().load(cwd);
	}, [cwd]);
	const row = rows.find((r) => r.key === selectedKey) ?? rows.find((r) => r.bot.main) ?? rows[0] ?? null;
	const loaded = useBotDetail(row, cwd);
	const bot = loaded.detail?.id === row?.bot.id ? loaded : { ...loaded, detail: null };
	return { rows, row, bot, memory: useBotMemory(cwd), doc: useDocTarget(row?.key ?? null) };
}

/**
 * V2 Bot 设置页（负责人设计稿 BotSettingsView，接真实名册与定义文件）：
 * 左栏名册（insect-art 形象），中栏逐项配置（适度放宽），宽屏右栏可收起 Bot 摘要（运行 / 日程 / 记忆）。
 */
export function BotSettingsView() {
	const t = useT();
	const cwd = useSessionsStore((s) => s.cwd);
	const { creating, setCreating, busy, create } = useCreateBot(cwd);
	const { rows, row, bot, memory, doc } = useBotViewState(cwd);
	const { sideOpen, setSideOpen, compactRail } = useResponsiveSideOpen(doc.target !== null);
	const openDoc = (target: BotDocTarget | null) => {
		doc.setTarget(target);
		setSideOpen(true);
	};
	return (
		<WorkbenchShell
			className={compactRail ? "v2-bot-shell v2-bot-shell-compact" : "v2-bot-shell"}
			side={
				row ? (
					<BotSidePane
						key={row.key}
						row={row}
						cwd={cwd}
						soul={soulDocFor(bot, cwd)}
						memory={memory}
						docTarget={doc.target}
						onDocTarget={openDoc}
						memoryFocus={doc.memoryFocus}
					/>
				) : undefined
			}
			sideHeader={<span className="v2-side-pane-title">{t("bots.v2.side.title")}</span>}
			sideLabel={t("bots.v2.side.title")}
			sideOpen={sideOpen}
			onSideOpenChange={setSideOpen}
		>
			<div
				className={`v2-bot-view${compactRail ? " is-compact-rail" : ""}`}
				data-testid="v2-bot-settings"
				data-compact-rail={compactRail ? "true" : undefined}
			>
				<BotRail
					rows={rows}
					selectedKey={row?.key ?? null}
					compact={compactRail}
					onSelect={(key) => useBotsStore.getState().select(key)}
					onCreate={() => setCreating(true)}
				/>
				{row && (
					<DetailPane key={row.key} row={row} cwd={cwd} bot={bot} memory={memory} onOpenDoc={openDoc} />
				)}
				{creating && (
					<CreateBotModal
						busy={busy}
						onClose={() => setCreating(false)}
						onCreate={(input) => void create(input)}
					/>
				)}
			</div>
		</WorkbenchShell>
	);
}
