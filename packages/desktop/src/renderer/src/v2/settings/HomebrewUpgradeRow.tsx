import type { HomebrewUpgradeResult } from "@drone/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { installUpdateWithGuard } from "../../lib/install-update-app";
import { pushToast } from "../../stores/toasts";
import { V2Button } from "../primitives";
import { askRestartConfirm } from "../product-confirms";
import { SettingRow, StreamBar } from "./parts";

function isTrustedReleaseUrl(raw: string | undefined): raw is string {
	if (!raw) return false;
	try {
		const parsed = new URL(raw);
		return (
			parsed.protocol === "https:" &&
			parsed.hostname === "github.com" &&
			parsed.pathname.startsWith("/Gyoungwe/Drone/")
		);
	} catch {
		return false;
	}
}

/** macOS Homebrew Cask 一键升级行（仅 Electron / 原生壳体变更时使用） */
export function HomebrewUpgradeRow() {
	const t = useT();
	const [updating, setUpdating] = useState(false);
	const [result, setResult] = useState<HomebrewUpgradeResult | null>(null);
	const mountedRef = useRef(true);
	const updatingRef = useRef(false);

	useEffect(
		() => () => {
			mountedRef.current = false;
		},
		[],
	);

	const handleUpgrade = useCallback(async () => {
		if (updatingRef.current) return;
		updatingRef.current = true;
		setUpdating(true);
		try {
			const res = await getPi().upgradeHomebrewShell();
			if (mountedRef.current) setResult(res);
		} catch (error) {
			if (!mountedRef.current) return;
			setResult({
				ok: false,
				updated: false,
				needsRestart: false,
				message: error instanceof Error ? error.message : String(error),
			});
		} finally {
			updatingRef.current = false;
			if (mountedRef.current) setUpdating(false);
		}
	}, []);

	const handleRestart = useCallback(() => {
		void installUpdateWithGuard(askRestartConfirm).catch((error) => {
			pushToast("error", "contextMenu.failed", String((error as Error)?.message ?? error));
		});
	}, []);

	const releaseUrl = isTrustedReleaseUrl(result?.releaseUrl) ? result.releaseUrl : undefined;

	return (
		<SettingRow
			testId="v2-about-homebrew"
			title={t("settings.v2.about.homebrew")}
			hint={t("settings.v2.about.homebrewHint")}
			control={
				<>
					{result?.needsRestart ? (
						<V2Button variant="primary" size="sm" onClick={handleRestart}>
							{t("settings.v2.about.homebrewRestartNow")}
						</V2Button>
					) : (
						<V2Button size="sm" disabled={updating} onClick={() => void handleUpgrade()}>
							{updating ? t("settings.v2.about.homebrewUpgrading") : t("settings.v2.about.homebrewUpgrade")}
						</V2Button>
					)}
					{releaseUrl && (
						<V2Button size="sm" onClick={() => void getPi().openExternal(releaseUrl)}>
							{t("settings.v2.about.homebrewDownload")}
						</V2Button>
					)}
				</>
			}
		>
			{result?.message && (
				<p
					className="v2-set-row-hint"
					role="status"
					aria-live="polite"
					data-testid="v2-about-homebrew-status"
				>
					{result.message}
				</p>
			)}
			<StreamBar active={updating} />
		</SettingRow>
	);
}
