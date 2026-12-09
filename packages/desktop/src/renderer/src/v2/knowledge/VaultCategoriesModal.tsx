import type { KnowledgeAction, VaultCategoriesResultView, VaultCategoryView } from "@drone/shared";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { getPi } from "../../api";
import { type MessageKey, useT } from "../../i18n";
import { stripIpcErrorPrefix } from "../../lib/format";
import { CountBadge, EditorialModal, InlineBanner, V2Button } from "../primitives";
import { BUILTIN_WIKI_CATEGORY_SET, resolveCategoryDisplayLabel } from "./knowledge-categories";
import { VaultCategoryRow } from "./VaultCategoryRow";
import "./knowledge-categories-modal.css";

export interface VaultCategoriesMutationInfo {
	removedCategoryId?: string;
}

export interface VaultCategoriesModalProps {
	categoriesState: VaultCategoriesResultView | null;
	bindingRevision: number | null;
	cwd: string | null;
	onClose: () => void;
	onMutated: (info?: VaultCategoriesMutationInfo) => void;
}

type InlineState =
	| { mode: "none" }
	| { mode: "edit"; id: string; label: string; aliases: string }
	| { mode: "merge"; id: string; targetId: string; rewrite: boolean }
	| { mode: "delete"; id: string };

const NONE_INLINE: InlineState = { mode: "none" };
const parseAliases = (raw: string) =>
	raw
		.split(/[,，]/u)
		.map((part) => part.trim())
		.filter(Boolean);
const formatError = (err: unknown) => stripIpcErrorPrefix(err instanceof Error ? err.message : String(err));

function mergePropState(
	prev: VaultCategoriesResultView | null,
	incoming: VaultCategoriesResultView | null,
	bindingRevision: number | null,
): VaultCategoriesResultView | null {
	if (!incoming) return bindingRevision === null ? null : prev;
	if (!prev || incoming.bindingRevision !== prev.bindingRevision) return incoming;
	return incoming.registryRevision >= prev.registryRevision ? incoming : prev;
}

function useCategoriesModalState(props: VaultCategoriesModalProps) {
	const t = useT();
	const [state, setState] = useState<VaultCategoriesResultView | null>(props.categoriesState);
	const [busy, setBusy] = useState(false);
	const busyRef = useRef(false);
	const [errorMsg, setErrorMsg] = useState<string | null>(null);
	const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
	const [createForm, setCreateForm] = useState({ label: "", aliases: "" });
	const [inline, setInline] = useState<InlineState>(NONE_INLINE);
	useEffect(
		() => setState((prev) => mergePropState(prev, props.categoriesState, props.bindingRevision)),
		[props.categoriesState, props.bindingRevision],
	);

	const runAction = async (
		action: KnowledgeAction,
		payload: Record<string, unknown>,
		removedCategoryId?: string,
	) => {
		if (busyRef.current) return false;
		busyRef.current = true;
		setBusy(true);
		setErrorMsg(null);
		setNoticeMsg(null);
		try {
			const rev = state?.bindingRevision ?? props.bindingRevision;
			const res = (await getPi().knowledgeAct({
				action,
				input: {
					...(typeof rev === "number" ? { revision: rev } : {}),
					expectedRevision: state?.registryRevision ?? 0,
					...payload,
				},
				...(props.cwd ? { cwd: props.cwd } : {}),
			})) as VaultCategoriesResultView;
			if (res && typeof res === "object" && Array.isArray(res.categories)) setState(res);
			if (typeof res?.rewritten === "number") {
				setNoticeMsg(
					t("memoryPage.v2.categoriesModal.mergedRewritten", {
						rewritten: res.rewritten,
						skipped: res.skipped ?? 0,
					}),
				);
			}
			setInline(NONE_INLINE);
			props.onMutated(removedCategoryId ? { removedCategoryId } : undefined);
			return true;
		} catch (err) {
			setErrorMsg(formatError(err));
			return false;
		} finally {
			busyRef.current = false;
			setBusy(false);
		}
	};
	return { state, busy, errorMsg, noticeMsg, createForm, setCreateForm, inline, setInline, runAction };
}

function CreateCategorySection(props: {
	label: string;
	aliases: string;
	busy: boolean;
	onLabel: (v: string) => void;
	onAliases: (v: string) => void;
	onSubmit: () => void;
}) {
	const t = useT();
	return (
		<section className="v2-kn-cat-section">
			<h3 className="v2-kn-cat-heading">{t("memoryPage.v2.categoriesModal.createTitle")}</h3>
			<div className="v2-kn-cat-create">
				<input
					type="text"
					className="v2-kn-cat-input"
					value={props.label}
					placeholder={t("memoryPage.v2.categoriesModal.namePlaceholder")}
					disabled={props.busy}
					onChange={(e) => props.onLabel(e.target.value)}
					data-testid="v2-kn-cat-create-name"
				/>
				<input
					type="text"
					className="v2-kn-cat-input"
					value={props.aliases}
					placeholder={t("memoryPage.v2.categoriesModal.aliasesPlaceholder")}
					disabled={props.busy}
					onChange={(e) => props.onAliases(e.target.value)}
					data-testid="v2-kn-cat-create-aliases"
				/>
				<V2Button
					size="sm"
					variant="primary"
					disabled={props.busy || !props.label.trim()}
					onClick={props.onSubmit}
					data-testid="v2-kn-cat-create-submit"
				>
					{props.busy
						? t("memoryPage.v2.categoriesModal.creatingBtn")
						: t("memoryPage.v2.categoriesModal.createBtn")}
				</V2Button>
			</div>
		</section>
	);
}

function CategoriesModalBody(props: {
	s: ReturnType<typeof useCategoriesModalState>;
	renderRow: (entry: VaultCategoryView, kind: "discovered" | "custom" | "builtin") => ReactNode;
	onCreate: () => void;
}) {
	const t = useT();
	const { s } = props;
	const builtins = useMemo(
		() => (s.state?.categories ?? []).filter((c) => c.builtIn || BUILTIN_WIKI_CATEGORY_SET.has(c.id)),
		[s.state],
	);
	const customs = useMemo(
		() => (s.state?.categories ?? []).filter((c) => !c.builtIn && !BUILTIN_WIKI_CATEGORY_SET.has(c.id)),
		[s.state],
	);
	const discovered = s.state?.discovered ?? [];
	if (!s.state)
		return <InlineBanner tone="warn">{t("memoryPage.v2.categoriesModal.unboundHint")}</InlineBanner>;
	return (
		<>
			<CreateCategorySection
				label={s.createForm.label}
				aliases={s.createForm.aliases}
				busy={s.busy}
				onLabel={(label) => s.setCreateForm((prev) => ({ ...prev, label }))}
				onAliases={(aliases) => s.setCreateForm((prev) => ({ ...prev, aliases }))}
				onSubmit={props.onCreate}
			/>
			{discovered.length > 0 && (
				<section className="v2-kn-cat-section" data-testid="v2-kn-cat-discovered">
					<h3 className="v2-kn-cat-heading">
						<span>{t("memoryPage.v2.categoriesModal.discoveredTitle")}</span>
						<CountBadge count={discovered.length} />
					</h3>
					<div className="v2-kn-cat-list">{discovered.map((e) => props.renderRow(e, "discovered"))}</div>
				</section>
			)}
			<section className="v2-kn-cat-section" data-testid="v2-kn-cat-custom">
				<h3 className="v2-kn-cat-heading">
					<span>{t("memoryPage.v2.categoriesModal.customTitle")}</span>
					<CountBadge count={customs.length} />
				</h3>
				{customs.length === 0 ? (
					<p className="v2-kn-cat-empty">{t("memoryPage.v2.categoriesModal.emptyCustom")}</p>
				) : (
					<div className="v2-kn-cat-list">{customs.map((e) => props.renderRow(e, "custom"))}</div>
				)}
			</section>
			<section className="v2-kn-cat-section" data-testid="v2-kn-cat-builtin">
				<h3 className="v2-kn-cat-heading">
					<span>{t("memoryPage.v2.categoriesModal.builtinTitle")}</span>
					<CountBadge count={builtins.length} />
				</h3>
				<div className="v2-kn-cat-list">{builtins.map((e) => props.renderRow(e, "builtin"))}</div>
			</section>
		</>
	);
}

function buildRowCallbacks(
	s: ReturnType<typeof useCategoriesModalState>,
	entry: VaultCategoryView,
	kind: "discovered" | "custom" | "builtin",
	targets: ReadonlyArray<{ value: string; label: string }>,
) {
	const editState = s.inline.mode === "edit" && s.inline.id === entry.id ? s.inline : null;
	const mergeState = s.inline.mode === "merge" && s.inline.id === entry.id ? s.inline : null;
	return {
		onStartEdit: () =>
			s.setInline({ mode: "edit", id: entry.id, label: entry.label, aliases: entry.aliases.join(", ") }),
		onStartMerge: () =>
			s.setInline({ mode: "merge", id: entry.id, targetId: targets[0]?.value ?? "", rewrite: false }),
		onStartDelete: kind === "custom" ? () => s.setInline({ mode: "delete", id: entry.id }) : undefined,
		onPromote:
			kind === "discovered"
				? () => void s.runAction("categoryPromote", { id: entry.id, label: entry.label || entry.id })
				: undefined,
		onConfirmDelete:
			kind === "custom" ? () => void s.runAction("categoryDelete", { id: entry.id }, entry.id) : undefined,
		onEditLabel: (label: string) => s.setInline((prev) => (prev.mode === "edit" ? { ...prev, label } : prev)),
		onEditAliases: (aliases: string) =>
			s.setInline((prev) => (prev.mode === "edit" ? { ...prev, aliases } : prev)),
		onSaveEdit: () =>
			editState &&
			void s.runAction("categoryRename", {
				id: entry.id,
				label: editState.label.trim(),
				aliases: parseAliases(editState.aliases),
			}),
		onMergeTarget: (targetId: string) =>
			s.setInline((prev) => (prev.mode === "merge" ? { ...prev, targetId } : prev)),
		onMergeRewrite: (rewrite: boolean) =>
			s.setInline((prev) => (prev.mode === "merge" ? { ...prev, rewrite } : prev)),
		onConfirmMerge: () =>
			mergeState &&
			void s.runAction(
				"categoryMerge",
				{ sourceId: entry.id, targetId: mergeState.targetId, rewriteNotes: mergeState.rewrite },
				entry.id,
			),
		onCancelInline: () => s.setInline(NONE_INLINE),
	};
}

function buildRowRenderer(s: ReturnType<typeof useCategoriesModalState>, t: (key: MessageKey) => string) {
	const targetsFor = (sourceId: string) =>
		(s.state?.categories ?? [])
			.filter((c) => c.id !== sourceId)
			.map((c) => ({ value: c.id, label: `${resolveCategoryDisplayLabel(c.id, c, t, "cat")} (${c.id})` }));
	return (entry: VaultCategoryView, kind: "discovered" | "custom" | "builtin") => {
		const targets = targetsFor(entry.id);
		const editing = s.inline.mode === "edit" && s.inline.id === entry.id;
		const merging = s.inline.mode === "merge" && s.inline.id === entry.id;
		const confirmingDelete = s.inline.mode === "delete" && s.inline.id === entry.id;
		return (
			<VaultCategoryRow
				key={entry.id}
				entry={entry}
				kind={kind}
				busy={s.busy}
				editing={editing}
				merging={merging}
				confirmingDelete={confirmingDelete}
				editLabel={editing && s.inline.mode === "edit" ? s.inline.label : ""}
				editAliases={editing && s.inline.mode === "edit" ? s.inline.aliases : ""}
				mergeTargetId={merging && s.inline.mode === "merge" ? s.inline.targetId : ""}
				mergeRewrite={merging && s.inline.mode === "merge" ? s.inline.rewrite : false}
				mergeTargets={targets}
				{...buildRowCallbacks(s, entry, kind, targets)}
			/>
		);
	};
}

/** 知识库动态分类管理弹窗：基于 EditorialModal + V2 原语，所有校验/合并逻辑由 pi-knowledge 独占。 */
export function VaultCategoriesModal(props: VaultCategoriesModalProps) {
	const t = useT();
	const s = useCategoriesModalState(props);
	const renderRow = buildRowRenderer(s, t);
	const handleCreate = async () => {
		const label = s.createForm.label.trim();
		if (!label || s.busy) return;
		const aliases = parseAliases(s.createForm.aliases);
		if (await s.runAction("categoryCreate", { label, ...(aliases.length ? { aliases } : {}) }))
			s.setCreateForm({ label: "", aliases: "" });
	};

	return (
		<EditorialModal
			open
			size="md"
			title={t("memoryPage.v2.categoriesModal.title")}
			subtitle={t("memoryPage.v2.categoriesModal.subtitle")}
			onClose={s.busy ? undefined : props.onClose}
			testId="v2-kn-categories-modal"
			footer={
				<V2Button size="sm" variant="primary" disabled={s.busy} onClick={props.onClose}>
					{t("memoryPage.v2.categoriesModal.doneBtn")}
				</V2Button>
			}
		>
			<div className="v2-kn-cat-modal">
				<InlineBanner tone="info">{t("memoryPage.v2.categoriesModal.ruleBanner")}</InlineBanner>
				{s.errorMsg && (
					<InlineBanner tone="err" testId="v2-kn-cat-error">
						{s.errorMsg}
					</InlineBanner>
				)}
				{s.noticeMsg && (
					<InlineBanner tone="ok" testId="v2-kn-cat-notice">
						{s.noticeMsg}
					</InlineBanner>
				)}
				<CategoriesModalBody s={s} renderRow={renderRow} onCreate={() => void handleCreate()} />
			</div>
		</EditorialModal>
	);
}
