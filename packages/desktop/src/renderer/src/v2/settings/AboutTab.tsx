import type { AppInfo } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { WordmarkLockup } from "../../components/ui/WordmarkLockup";
import { useT } from "../../i18n";
import { useUpdateStore } from "../../stores/update";
import { updateAction } from "../update-action";
import { GroupLabel, Rows, SettingRow, StreamBar } from "./parts";

/** 静态地平线小景：天文太阳 + 起伏地平线 + 蒲公英 / 石块 / 嫩枝 / 麦穗（1px 线描，全部走语义 Token） */
function HorizonVignette() {
	return (
		<svg viewBox="0 0 420 58" className="v2-set-vignette" fill="none" aria-hidden="true">
			<circle cx="356" cy="16" r="6.5" stroke="var(--color-sun-stroke)" strokeWidth="1.2" />
			<circle
				cx="356"
				cy="16"
				r="11"
				stroke="var(--color-border-strong)"
				strokeWidth="0.9"
				strokeDasharray="2 3"
			/>
			<path d="M 16 44 Q 120 34, 215 41 T 404 43" stroke="var(--color-border-strong)" strokeWidth="1.2" />
			<line x1="88" y1="40" x2="88" y2="27" stroke="var(--color-ok)" strokeWidth="1.1" />
			<circle
				cx="88"
				cy="25"
				r="3.5"
				stroke="var(--color-ink-dim)"
				strokeWidth="1"
				strokeDasharray="1.5 1.8"
			/>
			<path
				d="M 152 40 L 157 35 L 164 36.5 L 168 40 Z"
				fill="var(--color-surface)"
				stroke="var(--color-ink-faint)"
				strokeWidth="1"
			/>
			<path d="M 218 41 Q 217 33, 219 28" stroke="var(--color-ok)" strokeWidth="1.2" />
			<ellipse cx="215" cy="34" rx="3" ry="1.5" transform="rotate(-30 215 34)" fill="var(--color-ok)" />
			<ellipse cx="222" cy="32" rx="3" ry="1.5" transform="rotate(30 222 32)" fill="var(--color-ok)" />
			<path d="M 326 42 L 326 27" stroke="var(--color-ink-2)" strokeWidth="1.1" />
			<ellipse
				cx="323.5"
				cy="31"
				rx="1.4"
				ry="2.2"
				transform="rotate(-25 323.5 31)"
				fill="var(--color-stream-head)"
			/>
			<ellipse
				cx="328.5"
				cy="30"
				rx="1.4"
				ry="2.2"
				transform="rotate(25 328.5 30)"
				fill="var(--color-stream-head)"
			/>
		</svg>
	);
}

/** 版本行：更新按钮走 updateAction 状态机（检查 → 下载 vX → 重启安装） */
function VersionRow({ info }: { info: AppInfo | null }) {
	const t = useT();
	const state = useUpdateStore((s) => s.state);
	const item = updateAction(state, info, t);
	const busy = state?.phase === "checking" || state?.phase === "downloading";
	return (
		<SettingRow
			title={t("settings.v2.about.version")}
			hint={
				<span className="v2-set-mono">
					{info ? `Drone ${info.version}（Electron ${info.electron} · ${info.platform}-${info.arch}）` : "…"}
				</span>
			}
			control={
				<button
					type="button"
					className="v2-set-btn is-primary"
					disabled={item.disabled}
					onClick={item.onSelect}
				>
					{item.label}
				</button>
			}
		>
			<StreamBar active={busy} />
		</SettingRow>
	);
}

/** 关于：品牌锁字 + 地平线小景 / 版本与检查更新 / 内置编队 / 数据去向 */
export function AboutTab() {
	const t = useT();
	const [info, setInfo] = useState<AppInfo | null>(null);
	useEffect(() => {
		void getPi()
			.getAppInfo()
			.then(setInfo)
			.catch(() => setInfo(null));
	}, []);
	return (
		<section role="tabpanel" aria-label={t("settings.v2.tab.about")} data-testid="v2-settings-about">
			<div className="v2-set-about-hero">
				<WordmarkLockup
					size="compact"
					eyebrow="DRONE DESKTOP · WORKBENCH"
					subtitle={t("home.splash.subtitle")}
					status="done"
				/>
				<HorizonVignette />
			</div>
			<GroupLabel>{t("settings.v2.about.group")}</GroupLabel>
			<Rows>
				<VersionRow info={info} />
				<SettingRow
					title={t("settings.v2.about.squadron")}
					hint={t("settings.v2.about.squadronHint")}
					control={<span className="v2-set-badge">5 Bots</span>}
				/>
				<SettingRow
					title={t("settings.v2.about.privacy")}
					hint={t("settings.v2.about.privacyHint")}
					control={<span className="v2-set-chip is-ok">{t("settings.v2.about.privacyBadge")}</span>}
				/>
			</Rows>
		</section>
	);
}
