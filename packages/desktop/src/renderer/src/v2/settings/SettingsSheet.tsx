import { type ReactNode, useEffect, useRef, useState } from "react";
import { CloseIcon } from "../../components/icons";
import { useDialogLayer } from "../../components/ui/dialog-stack";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { ResizableRail } from "../shell/ResizableRail";
import { AboutTab } from "./AboutTab";
import { AppearanceTab } from "./AppearanceTab";
import { useJevSettingsFocus } from "./jev-focus-store";
import { ProvidersTab } from "./ProvidersTab";
import { resolveSettingsTab, V2_SETTINGS_TABS, type V2SettingsTab } from "./settings-tabs";
import "./settings.css";
import "./decision-model.css";

const icon = (children: ReactNode) => (
	<svg
		width="14"
		height="14"
		viewBox="0 0 24 24"
		fill="none"
		stroke="currentColor"
		strokeWidth="1.6"
		strokeLinecap="round"
		aria-hidden="true"
	>
		{children}
	</svg>
);

/** 图标按需生成（不在模块加载时建 JSX） */
const TAB_ICONS: Record<V2SettingsTab, () => ReactNode> = {
	appearance: () =>
		icon(
			<>
				<circle cx="12" cy="12" r="4" />
				<path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
			</>,
		),
	providers: () => icon(<path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5" />),
	about: () =>
		icon(
			<>
				<circle cx="12" cy="12" r="9" />
				<path d="M12 16v-4M12 8h.01" />
			</>,
		),
};

const PANELS: Record<V2SettingsTab, () => ReactNode> = {
	appearance: AppearanceTab,
	providers: ProvidersTab,
	about: AboutTab,
};

function Rail({
	tab,
	onTab,
	version,
}: {
	tab: V2SettingsTab;
	onTab: (tab: V2SettingsTab) => void;
	version: string;
}) {
	const t = useT();
	return (
		<ResizableRail
			storageKey="drone.v2.rail.settings.v2"
			defaultWidth={136}
			min={120}
			max={240}
			testId="v2-settings-rail-resizer"
		>
			<nav className="v2-set-rail" aria-label={t("settings.v2.title")}>
				<div>
					<div className="v2-set-rail-head">
						<div className="v2-set-rail-title" id="v2-settings-title">
							{t("settings.v2.title")}
						</div>
						<div className="v2-set-rail-sub">{t("settings.v2.subtitle")}</div>
					</div>
					<div className="v2-set-tabs" role="tablist">
						{V2_SETTINGS_TABS.map((key) => (
							<button
								key={key}
								id={`v2-settings-tab-${key}`}
								type="button"
								role="tab"
								aria-selected={tab === key}
								aria-controls={`v2-settings-panel-${key}`}
								className={`v2-set-tab${tab === key ? " is-active" : ""}`}
								onClick={() => onTab(key)}
							>
								{TAB_ICONS[key]()}
								<span>{t(`settings.v2.tab.${key}`)}</span>
							</button>
						))}
					</div>
				</div>
				<div className="v2-set-rail-foot">
					<span>{t("settings.v2.footer")}</span>
					<span>v{version}</span>
				</div>
			</nav>
		</ResizableRail>
	);
}

/** 挪走的分类叫什么：插件自带的设置页统称「插件」 */
function movedName(category: string, t: ReturnType<typeof useT>): string {
	return category.startsWith("plugin:")
		? t("settings.category.plugins")
		: t(`settings.category.${category as "general"}`);
}

function Sheet({ version }: { version: string }) {
	const t = useT();
	const category = useSettingsStore((s) => s.category);
	const jevPendingSeq = useJevSettingsFocus((s) => s.pendingSeq);
	const close = () => {
		useJevSettingsFocus.getState().ackExpand();
		useSettingsStore.getState().setOpen(false);
	};
	const [{ tab, moved }, setView] = useState(() => resolveSettingsTab(category));
	const sheetRef = useRef<HTMLDivElement>(null);
	useDialogLayer(close);
	useEffect(() => {
		if (jevPendingSeq > 0) setView({ tab: "providers" });
	}, [jevPendingSeq]);
	// 焦点落在整张设置窗上（不让关闭钮一打开就亮焦点框）；Esc 由 dialog-stack 统一处理
	useEffect(() => sheetRef.current?.focus(), []);
	const Panel = PANELS[tab];
	return (
		<div className="v2-set-scrim" data-testid="v2-settings" onPointerDown={close}>
			<div
				ref={sheetRef}
				tabIndex={-1}
				className="v2-set-sheet"
				role="dialog"
				aria-modal="true"
				aria-labelledby="v2-settings-title"
				onPointerDown={(e) => e.stopPropagation()}
			>
				<Rail tab={tab} onTab={(next) => setView({ tab: next })} version={version} />
				<button
					type="button"
					className="v2-set-close"
					aria-label={t("common.close")}
					data-testid="v2-settings-close"
					onClick={close}
				>
					<CloseIcon size={13} />
					<span>{t("common.close")}</span>
					<kbd className="v2-set-close-kbd">ESC</kbd>
				</button>
				<main className="v2-set-main">
					<div className="v2-set-body">
						{moved && (
							<p className="v2-set-moved" role="status">
								{t("settings.v2.moved", { name: movedName(moved, t) })}
							</p>
						)}
						<Panel />
					</div>
				</main>
			</div>
		</div>
	);
}

/**
 * V2 系统设置（严格三类：外观 / 模型提供商 / 关于），开合沿用 useSettingsStore：
 * openWith(category) 的旧分类经 resolveSettingsTab 落到对应分页；每次打开都按当时的分类重新定位。
 */
export function SettingsSheet({ version }: { version: string }) {
	const open = useSettingsStore((s) => s.open);
	return open ? <Sheet version={version} /> : null;
}
