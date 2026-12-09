import { useI18nStore, useT } from "../../i18n";
import { localizeRuntimeMessage } from "../../i18n/localize-runtime-message";
import { isDailyCwd } from "../../lib/daily";
import { basenameOf } from "../../lib/format";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useProjectsStore } from "../../stores/projects";
import { ActionChip, CountBadge, Select, UnderlineTabs, V2Button } from "../primitives";
import type { CognitiveLayer } from "./types";
import type { KnView } from "./use-kn-view";

/** 页头：标题 + 说明，右侧收敛为【绑定/知识库设置】+ 唯一主操作【体检与整理审核】。 */
export function PageHead({ view }: { view: KnView }) {
	const t = useT();
	const unbound = view.vault.kind === "unconfigured";
	return (
		<header className="v2-kn-head">
			<div>
				<h1 className="v2-kn-h1">{t("memoryPage.v2.title")}</h1>
				<p className="v2-kn-sub">{t("memoryPage.v2.subtitle")}</p>
			</div>
			<div className="v2-kn-row">
				<V2Button
					size="sm"
					variant={unbound ? "primary" : "secondary"}
					onClick={() => view.setVaultModal("bind")}
					data-testid="v2-kn-head-bind-btn"
				>
					{t(unbound ? "memoryPage.v2.vaultUi.bindBtn" : "memoryPage.v2.vaultUi.settingsBtn")}
				</V2Button>
				<V2Button
					size="sm"
					variant={unbound ? "secondary" : "primary"}
					onClick={() => view.setVaultModal("tidy")}
					data-testid="v2-kn-head-tidy-btn"
				>
					<span>{t("memoryPage.v2.vaultUi.tidyBtn")}</span>
					{view.pendingBadgeCount > 0 && (
						<CountBadge count={view.pendingBadgeCount} testId="v2-kn-pending-badge" />
					)}
				</V2Button>
			</div>
		</header>
	);
}

function VaultLabel({ view }: { view: KnView }) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const { vault } = view;
	const text =
		vault.kind === "ready"
			? vault.project
				? t("memoryPage.v2.vault.readyProject", {
						label: vault.label,
						project: vault.project,
						count: vault.noteCount,
					})
				: t("memoryPage.v2.vault.ready", { label: vault.label, count: vault.noteCount })
			: vault.kind === "error"
				? t("memoryPage.v2.vault.error", { message: localizeRuntimeMessage(vault.message, language) })
				: t(`memoryPage.v2.vault.${vault.kind}`);
	return (
		<ActionChip
			className="v2-kn-vault"
			data-state={vault.kind}
			onClick={() => view.setVaultModal("bind")}
			title={t("memoryPage.v2.vaultUi.switchVaultHint")}
			data-testid="v2-kn-vault-pill"
			label={
				<span role="status" data-state={vault.kind}>
					{text}
				</span>
			}
			trailing={
				<span className="v2-kn-vault-cta">
					{t(
						vault.kind === "unconfigured"
							? "memoryPage.v2.vaultUi.pillBind"
							: "memoryPage.v2.vaultUi.pillSwitch",
					)}
				</span>
			}
		/>
	);
}

const LAYERS: readonly CognitiveLayer[] = ["knowledge", "wiki", "memory"];

function LayerTabs({ view }: { view: KnView }) {
	const t = useT();
	const counts: Record<CognitiveLayer, number> = {
		knowledge: view.data.docs.length,
		wiki: view.data.nodes.length,
		memory: view.memory.total,
	};
	return (
		<UnderlineTabs
			className="v2-kn-layer-tabs"
			ariaLabel={t("memoryPage.v2.layersLabel")}
			value={view.nav.layer}
			tabs={LAYERS.map((layer) => ({
				id: layer,
				label: t(`memoryPage.v2.layer.${layer}`),
				count: counts[layer],
			}))}
			onChange={(layer) => view.actions.switchLayer(layer)}
		/>
	);
}

function SearchIcon() {
	return (
		<svg
			width="13"
			height="13"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.8"
			strokeLinecap="round"
			className="v2-kn-search-icon"
			aria-hidden="true"
		>
			<circle cx="11" cy="11" r="7" />
			<line x1="20" y1="20" x2="16.65" y2="16.65" />
		</svg>
	);
}

function ProjectScopeSelect({ view }: { view: KnView }) {
	const t = useT();
	const targetCwd = useKnowledgeStore((s) => s.targetCwd);
	const addedProjects = useProjectsStore((s) => s.addedProjects);
	const allSessions = useProjectsStore((s) => s.allSessions);
	const seen = new Set<string>();
	const options = [{ value: "", label: t("memoryPage.v2.scopeAll") }];
	const pushProject = (cwd: string) => {
		const trimmed = cwd.trim();
		if (!trimmed || isDailyCwd(trimmed) || seen.has(trimmed)) return;
		seen.add(trimmed);
		options.push({ value: trimmed, label: basenameOf(trimmed) || trimmed });
	};
	for (const cwd of addedProjects) pushProject(cwd);
	for (const s of allSessions) if (s.cwd) pushProject(s.cwd);
	if (targetCwd) pushProject(targetCwd);
	return (
		<div data-testid="v2-kn-scope-select">
			<Select
				size="sm"
				label={t("memoryPage.v2.scopeLabel")}
				value={targetCwd ?? ""}
				options={options}
				onChange={(next) =>
					useKnowledgeStore.getState().setTarget({ cwd: next || null, layer: view.nav.layer })
				}
			/>
		</div>
	);
}

/** 三层切换 + 显式项目范围选择 + Vault 指示 + 搜索，底部 1px 细线。 */
export function LayerToolbar({ view }: { view: KnView }) {
	const t = useT();
	return (
		<div className="v2-kn-toolbar">
			<div className="v2-kn-row">
				<LayerTabs view={view} />
				<ProjectScopeSelect view={view} />
				{view.nav.layer !== "memory" && <VaultLabel view={view} />}
			</div>
			<div className="v2-kn-search">
				<SearchIcon />
				<input
					type="search"
					aria-label={t("memoryPage.v2.search")}
					value={view.nav.query}
					onChange={(e) => view.patch({ query: e.target.value })}
					placeholder={t("memoryPage.v2.search")}
				/>
			</div>
		</div>
	);
}
