import { attentionTitle } from "@drone/shared";
import { useEffect } from "react";
import { getPi } from "../api";
import { useTranscriptStore } from "../stores/transcript";

/** 角标图：红底白字圆点（Windows 任务栏 overlay icon 用）。jsdom / 无 canvas 时返回 null。 */
function badgeDataUrl(count: number): string | null {
	try {
		const c = document.createElement("canvas");
		c.width = c.height = 32;
		const g = c.getContext("2d");
		if (!g) return null;
		g.fillStyle = "#d6352c";
		g.beginPath();
		g.arc(16, 16, 16, 0, Math.PI * 2);
		g.fill();
		g.fillStyle = "#fff";
		g.font = "bold 20px system-ui, sans-serif";
		g.textAlign = "center";
		g.textBaseline = "middle";
		g.fillText(count > 9 ? "9+" : String(count), 16, 17);
		return c.toDataURL("image/png");
	} catch {
		return null;
	}
}

/** AwaitingInput（P14）：待答数 → 窗口标题 `(n)` 前缀 + dock / 任务栏角标；回答后清零。 */
export function useAttentionBadge(pendingAsks: number): void {
	const permissions = useTranscriptStore((s) =>
		Object.values(s.bySession).reduce((n, e) => n + e.pendingPermissions.length, 0),
	);
	const count = pendingAsks + permissions;
	useEffect(() => {
		document.title = attentionTitle(document.title, count);
		void getPi()
			.setAttentionBadge(count, count > 0 ? badgeDataUrl(count) : null)
			.catch(() => {});
	}, [count]);
}
