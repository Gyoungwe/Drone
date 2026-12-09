import type { ThirdPartyNpmUpdateInfo } from "@drone/shared";
import { useState } from "react";
import { getPi } from "../../api";
import { translate, useI18nStore, useT } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { V2Button } from "../primitives";
import { StreamBar } from "../settings/parts";
import type { RowEnv } from "./CapabilityRowActions";
import type { CapItem } from "./capability-items";
import { reportFailure } from "./skill-actions";

function toastCheckOutcome(packageName: string, matched: ThirdPartyNpmUpdateInfo | null): void {
	const lang = useI18nStore.getState().language;
	if (!matched) {
		pushToast("info", "skillsConnections.v2.npmUpdate.check", packageName);
		return;
	}
	if (matched.error) {
		pushToast("error", "skillsConnections.v2.failed", `${packageName} · ${matched.error}`);
		return;
	}
	const detail =
		matched.updateAvailable && matched.latestVersion
			? translate(lang, "skillsConnections.v2.npmUpdate.available", { version: matched.latestVersion })
			: translate(lang, "skillsConnections.v2.npmUpdate.upToDate", {
					version: matched.currentVersion ?? matched.latestVersion ?? "",
				});
	pushToast("info", "skillsConnections.v2.npmUpdate.check", `${packageName} · ${detail}`);
}

/** 第三方 npm Pi 扩展原地检查与更新按钮组（不用于锁版首方扩展与本地/git 源）。 */
export function NpmUpdateButtons({ item, env }: { item: CapItem; env: RowEnv }) {
	const t = useT();
	const target = item.npmUpdate;
	const [busy, setBusy] = useState<"check" | "update" | null>(null);
	const [status, setStatus] = useState<ThirdPartyNpmUpdateInfo | null>(null);

	if (!target) return null;

	const handleCheck = () => {
		setBusy("check");
		void getPi()
			.checkThirdPartyNpmUpdates(env.cwd ?? undefined)
			.then((results) => {
				const matched =
					results.find((r) => r.source === target.source && r.scope === target.scope) ??
					results.find((r) => r.packageName === target.packageName && r.scope === target.scope) ??
					null;
				setStatus(matched);
				toastCheckOutcome(target.packageName, matched);
			})
			.catch(reportFailure)
			.finally(() => setBusy(null));
	};

	const handleUpdate = () => {
		setBusy("update");
		void getPi()
			.updateThirdPartyNpmPackage(target.source, target.scope, env.cwd ?? undefined)
			.then((result) => {
				const nextVersion = result.version ?? status?.latestVersion ?? "";
				setStatus(null);
				pushToast(
					"info",
					"skillsConnections.v2.npmUpdate.updatedToast",
					nextVersion ? `${target.packageName} · v${nextVersion}` : target.packageName,
				);
				env.onChanged();
			})
			.catch(reportFailure)
			.finally(() => setBusy(null));
	};

	const latestVersion = status?.updateAvailable ? status.latestVersion : null;

	return (
		<span className="v2-npm-update-group" data-testid={`v2-npm-update-${item.id}`}>
			<V2Button
				size="sm"
				disabled={busy !== null}
				onClick={handleCheck}
				data-testid={`v2-npm-check-${item.id}`}
			>
				{busy === "check"
					? t("skillsConnections.v2.npmUpdate.checking")
					: t("skillsConnections.v2.npmUpdate.check")}
			</V2Button>
			{latestVersion && (
				<V2Button
					size="sm"
					variant="primary"
					disabled={busy !== null}
					onClick={handleUpdate}
					data-testid={`v2-npm-apply-${item.id}`}
				>
					{busy === "update"
						? t("skillsConnections.v2.npmUpdate.updating")
						: t("skillsConnections.v2.npmUpdate.updateTo", { version: latestVersion })}
				</V2Button>
			)}
			<StreamBar active={busy !== null} />
		</span>
	);
}
