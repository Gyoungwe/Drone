import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useT } from "../../i18n";
import { markSplashPlayed, setSplashActive, shouldPlaySplash, splashMode } from "../../splash";
import { DroneSplashOverlay, type SplashCopy } from "./DroneSplashOverlay";

const MILESTONE_KEYS = ["search", "analyze", "write", "publish"] as const;

function useSplashCopy(): SplashCopy {
	const t = useT();
	return useMemo(
		() => ({
			ariaLabel: t("home.splash.ariaLabel"),
			eyebrow: t("home.splash.eyebrow"),
			title: "Drone",
			subtitle: t("home.splash.subtitle"),
			milestones: MILESTONE_KEYS.map((key) => ({
				pending: t(`home.splash.milestones.${key}.pending`),
				done: t(`home.splash.milestones.${key}.done`),
			})),
		}),
		[t],
	);
}

/**
 * 启动动画宿主（新旧外壳共用，挂在 React 根旁边）：按 splash.ts 的策略决定播不播、完整还是极速；
 * 点击或按 Esc 跳过；播完记下版本并卸载。顶部留 40px 给标签栏 / 拖动条，保持窗口可拖动。
 */
export function SplashHost({ version }: { version: string }) {
	const copy = useSplashCopy();
	const [mode] = useState(() => splashMode(version));
	const [open, setOpen] = useState(() => shouldPlaySplash());
	const [skip, setSkip] = useState(false);
	useLayoutEffect(() => {
		setSplashActive(open);
		return () => setSplashActive(false);
	}, [open]);
	useEffect(() => {
		if (!open) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") setSkip(true);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open]);
	if (!open) return null;
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: pointer shortcut only; Escape is the keyboard path
		// biome-ignore lint/a11y/useKeyWithClickEvents: Escape is handled on window above
		<div onClick={() => setSkip(true)}>
			<DroneSplashOverlay
				copy={copy}
				fast={mode === "fast"}
				insetTopPx={40}
				skip={skip}
				onComplete={() => {
					markSplashPlayed(version);
					setOpen(false);
				}}
			/>
		</div>
	);
}
