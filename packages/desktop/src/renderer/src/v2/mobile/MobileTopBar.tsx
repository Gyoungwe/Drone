import { useT } from "../../i18n";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { useMobileLinkPrefs } from "../settings/mobile-link-prefs";
import { useMobileNavStore } from "./use-mobile-layout";

function PlusGlyph() {
	return (
		<svg
			width="18"
			height="18"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.8"
			strokeLinecap="round"
			aria-hidden="true"
		>
			<line x1="12" y1="5" x2="12" y2="19" />
			<line x1="5" y1="12" x2="19" y2="12" />
		</svg>
	);
}

function GearGlyph() {
	return (
		<svg
			width="18"
			height="18"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.7"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<circle cx="12" cy="12" r="3.2" />
			<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.08a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
		</svg>
	);
}

function DroneMark() {
	return (
		<svg width="20" height="20" viewBox="0 0 128 128" aria-hidden="true" className="v2-m-brand-mark">
			<rect x="8" y="8" width="112" height="112" rx="26" fill="currentColor" />
			<path
				d="M45 43 H60 C74 43 84 52 84 64 C84 76 74 85 60 85 H45 Z"
				fill="none"
				stroke="var(--color-on-ink)"
				strokeWidth="10"
				strokeLinejoin="round"
			/>
			<circle cx="60" cy="64" r="7" fill="var(--color-on-ink)" />
		</svg>
	);
}

/** 手机端顶栏：替代桌面 40px 拖动条与左侧栏顶区，保留安全区、模式胶囊、新建任务与设置入口。 */
export function MobileTopBar() {
	const t = useT();
	const tab = useMobileNavStore((s) => s.tab);
	const forcedPreview = useMobileNavStore((s) => s.forcedPreview);
	const setTab = useMobileNavStore((s) => s.setTab);
	const setForcedPreview = useMobileNavStore((s) => s.setForcedPreview);
	const accessMode = useMobileLinkPrefs((s) => s.accessMode);
	const activeProjectName = useProjectsStore((s) => {
		const dir = s.selectedCwd;
		if (!dir) return null;
		const parts = dir.split(/[\\/]/).filter(Boolean);
		return parts.at(-1) ?? null;
	});

	const title =
		tab === "inbox"
			? t("mobileV2.inbox.title")
			: tab === "knowledge"
				? t("mobileV2.nav.knowledge")
				: tab === "hub"
					? t("mobileV2.nav.hub")
					: (activeProjectName ?? t("mobileV2.topBar.defaultTitle"));

	const readonly = accessMode === "readonly";

	const handleNewTask = () => {
		if (readonly) return;
		useSessionsStore.getState().createDraftSession();
		useUiStore.getState().setView("chat");
		setTab("chat");
	};

	const handleOpenSettings = () => {
		useSettingsStore.getState().openWith("appearance");
	};

	return (
		<header className="v2-m-topbar" data-testid="v2-mobile-topbar">
			<div className="v2-m-topbar-left">
				<DroneMark />
				<span className="v2-m-topbar-title">{title}</span>
			</div>
			<div className="v2-m-topbar-right">
				<span className={`v2-m-mode-pill${readonly ? " is-readonly" : ""}`} data-testid="v2-mobile-mode-pill">
					<span className="v2-m-mode-dot" aria-hidden="true" />
					<span>{readonly ? t("mobileV2.topBar.modeReadonly") : t("mobileV2.topBar.modeLocal")}</span>
				</span>
				{forcedPreview && (
					<button
						type="button"
						className="v2-m-exit-btn"
						aria-label={t("mobileV2.topBar.exitPreview")}
						title={t("mobileV2.topBar.exitPreview")}
						onClick={() => setForcedPreview(false)}
					>
						<span aria-hidden="true">×</span>
					</button>
				)}
				{!readonly && (
					<button
						type="button"
						className="v2-m-icon-btn"
						aria-label={t("mobileV2.topBar.newTask")}
						title={t("mobileV2.topBar.newTask")}
						data-testid="v2-mobile-new-task"
						onClick={handleNewTask}
					>
						<PlusGlyph />
					</button>
				)}
				<button
					type="button"
					className="v2-m-icon-btn"
					aria-label={t("mobileV2.topBar.openSettings")}
					title={t("mobileV2.topBar.openSettings")}
					data-testid="v2-mobile-open-settings"
					onClick={handleOpenSettings}
				>
					<GearGlyph />
				</button>
			</div>
		</header>
	);
}
