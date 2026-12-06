import { useT } from "../../i18n";

const SUPPORTED_FORMATS = ["obsidian", "logseq", "notion", "markdown"] as const;

export interface VaultOnboardingCardProps {
	onBind: () => void;
	onOpenTidyGuide: () => void;
}

/** 未绑定知识库时的编辑级引导卡：说明兼容本地目录格式，提供一键绑定与整理说明入口。 */
export function VaultOnboardingCard({ onBind, onOpenTidyGuide }: VaultOnboardingCardProps) {
	const t = useT();
	return (
		<section className="v2-kn-onboard" data-testid="v2-kn-vault-onboarding">
			<div className="v2-kn-onboard-eyebrow">{t("memoryPage.v2.vaultUi.onboardEyebrow")}</div>
			<h2 className="v2-kn-onboard-title">{t("memoryPage.v2.vaultUi.onboardTitle")}</h2>
			<p className="v2-kn-onboard-desc">{t("memoryPage.v2.vaultUi.onboardDesc")}</p>
			<div className="v2-kn-onboard-chips">
				{SUPPORTED_FORMATS.map((fmt) => (
					<span key={fmt} className="v2-kn-onboard-chip">
						{t(`memoryPage.v2.vaultUi.format.${fmt}`)}
					</span>
				))}
			</div>
			<div className="v2-kn-onboard-actions">
				<button
					type="button"
					className="v2-cap-btn is-primary"
					onClick={onBind}
					data-testid="v2-kn-onboard-bind-btn"
				>
					{t("memoryPage.v2.vaultUi.onboardPickBtn")}
				</button>
				<button
					type="button"
					className="v2-cap-btn"
					onClick={onOpenTidyGuide}
					data-testid="v2-kn-onboard-tidy-btn"
				>
					{t("memoryPage.v2.vaultUi.onboardTidyBtn")}
				</button>
			</div>
		</section>
	);
}
