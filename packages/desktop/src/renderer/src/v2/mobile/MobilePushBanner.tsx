import { useEffect, useState } from "react";
import { useT } from "../../i18n";
import {
	getWebPushStatus,
	subscribeWebPush,
	unsubscribeWebPush,
	type WebPushClientStatus,
} from "../../mobile-bridge/web-push-client";
import { pushToast } from "../../stores/toasts";
import { InlineBanner, StatusChip, V2Button } from "../primitives";

/** 移动端任务完成推送开关与 iPhone 添加到主屏幕轻引导（桌面端自动隐藏）。 */
export function MobilePushBanner() {
	const t = useT();
	const [status, setStatus] = useState<WebPushClientStatus | null>(null);
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		let cancelled = false;
		void getWebPushStatus().then((next) => {
			if (!cancelled) setStatus(next);
		});
		return () => {
			cancelled = true;
		};
	}, []);

	if (!status || status.kind === "desktop-ignored") return null;

	const handleToggle = async () => {
		if (busy) return;
		setBusy(true);
		try {
			const next = status.subscribed ? await unsubscribeWebPush() : await subscribeWebPush();
			setStatus(next);
			pushToast("info", next.subscribed ? "mobileV2.push.enabledToast" : "mobileV2.push.disabledToast");
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			pushToast("error", "mobileV2.push.failedToast", msg);
		} finally {
			setBusy(false);
		}
	};

	if (status.kind === "ios-needs-install") {
		return (
			<InlineBanner tone="info" className="v2-m-push-banner" testId="v2-mobile-push-ios-guide">
				<div className="v2-m-push-body">
					<strong className="v2-m-push-title">{t("mobileV2.push.iosTitle")}</strong>
					<p className="v2-m-push-hint">{t("mobileV2.push.iosHint")}</p>
				</div>
			</InlineBanner>
		);
	}

	if (status.kind === "unsupported") {
		return (
			<InlineBanner tone="info" className="v2-m-push-banner" testId="v2-mobile-push-unsupported">
				<div className="v2-m-push-body">
					<strong className="v2-m-push-title">{t("mobileV2.push.title")}</strong>
					<p className="v2-m-push-hint">{t("mobileV2.push.httpsRequiredHint")}</p>
				</div>
			</InlineBanner>
		);
	}

	return (
		<InlineBanner
			tone={status.kind === "denied" ? "warn" : "info"}
			className="v2-m-push-banner"
			testId="v2-mobile-push-banner"
		>
			<div className="v2-m-push-row">
				<div className="v2-m-push-body">
					<div className="v2-m-push-head">
						<strong className="v2-m-push-title">{t("mobileV2.push.title")}</strong>
						<StatusChip tone={status.subscribed ? "ok" : status.kind === "denied" ? "warn" : "idle"}>
							{status.subscribed
								? t("mobileV2.push.statusOn")
								: status.kind === "denied"
									? t("mobileV2.push.statusDenied")
									: t("mobileV2.push.statusOff")}
						</StatusChip>
					</div>
					<p className="v2-m-push-hint">
						{status.kind === "denied" ? t("mobileV2.push.deniedHint") : t("mobileV2.push.hint")}
					</p>
				</div>
				{status.kind !== "denied" && (
					<V2Button
						variant={status.subscribed ? "secondary" : "primary"}
						size="touch"
						disabled={busy}
						data-testid="v2-mobile-push-toggle"
						onClick={() => void handleToggle()}
					>
						{busy
							? t("mobileV2.push.working")
							: status.subscribed
								? t("mobileV2.push.disableBtn")
								: t("mobileV2.push.enableBtn")}
					</V2Button>
				)}
			</div>
		</InlineBanner>
	);
}
