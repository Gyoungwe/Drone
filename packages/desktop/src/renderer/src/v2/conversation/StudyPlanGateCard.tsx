import { localResourceHref } from "@drone/shared";
import { useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { COMPOSER_FOCUS_EVENT, NEW_SESSION_DRAFT_KEY, useDraftStore } from "../../stores/drafts";
import { isDraftSessionId, useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import type { UIToolCall } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import "./phase4-workbench.css";

export interface StudyPlanGroup {
	readonly name: string;
	readonly sampleSize: number;
	readonly role?: string;
}

export interface StudyPlanDetails {
	readonly hypothesisId: string;
	readonly title?: string;
	readonly groups: readonly StudyPlanGroup[];
	readonly covariates: readonly string[];
	readonly statisticalModel: string;
	readonly multipleTesting?: string;
	readonly acceptanceThresholds: readonly string[];
	readonly planSha256: string;
	readonly planPath?: string;
	readonly positiveControls: readonly string[];
	readonly negativeControls: readonly string[];
	readonly negativeLedgerChecked?: boolean;
	readonly lowPowerWarning: boolean;
}

const STUDY_PLAN_TOOLS = new Set(["evidence_freeze_plan", "study_plan_freeze"]);
const STUDY_PLAN_CUSTOM_TYPE = "pi-evidence:study-plan";
const asRec = (v: unknown): Record<string, unknown> | null =>
	v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const readStr = (rec: Record<string, unknown>, keys: readonly string[]): string =>
	keys
		.map((k) => rec[k])
		.find((v): v is string => typeof v === "string" && v.trim().length > 0)
		?.trim() ?? "";
const readList = (v: unknown): string[] =>
	typeof v === "string" && v.trim()
		? [v.trim()]
		: Array.isArray(v)
			? v.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean)
			: [];

function parseGroups(raw: unknown): StudyPlanGroup[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((item) => {
		const rec = asRec(item);
		const name = rec ? readStr(rec, ["name", "group", "label", "id"]) : "";
		if (!rec || !name) return [];
		const n = rec.sampleSize ?? rec.sample_size ?? rec.n ?? rec.replicates;
		const role = readStr(rec, ["role", "kind"]);
		return [
			{ name, sampleSize: typeof n === "number" && Number.isFinite(n) ? n : 0, ...(role ? { role } : {}) },
		];
	});
}

/** 解析 `evidence_freeze_plan` 工具结果或 `pi-evidence:study-plan` 条目。 */
export function parseStudyPlanDetails(raw: unknown): StudyPlanDetails | null {
	const root = asRec(raw);
	if (!root) return null;
	const rec = asRec(root.plan) ?? asRec(root.studyPlan) ?? root;
	const hypothesisId = readStr(rec, ["hypothesisId", "hypothesis_id", "studyId", "study_id", "inquiryId"]);
	const planSha256 =
		readStr(root, ["planSha256", "plan_sha256", "sha256", "hash"]) ||
		readStr(rec, ["planSha256", "plan_sha256", "sha256", "hash"]);
	const statisticalModel = readStr(rec, ["statisticalModel", "statistical_model", "testMethod", "model"]);
	const groups = parseGroups(rec.groups ?? rec.arms ?? rec.cohorts);
	if (!hypothesisId && !planSha256 && groups.length === 0 && !statisticalModel) return null;
	const controls = asRec(rec.controls);
	const lowPowerWarning =
		rec.lowPowerWarning === true ||
		rec.low_power_warning === true ||
		groups.some((g) => g.sampleSize > 0 && g.sampleSize < 3);
	const negativeLedgerChecked =
		typeof rec.negativeLedgerChecked === "boolean"
			? rec.negativeLedgerChecked
			: typeof rec.negative_ledger_checked === "boolean"
				? rec.negative_ledger_checked
				: undefined;
	return {
		hypothesisId: hypothesisId || "H-001",
		title: readStr(rec, ["title", "name", "summary"]) || undefined,
		groups,
		covariates: readList(rec.covariates ?? rec.batchFactors ?? rec.batch_factors),
		statisticalModel: statisticalModel || "—",
		multipleTesting: readStr(rec, ["multipleTesting", "multiple_testing", "correction"]) || undefined,
		acceptanceThresholds: readList(rec.acceptanceThresholds ?? rec.acceptance_thresholds ?? rec.thresholds),
		planSha256: planSha256 || "pending",
		planPath:
			readStr(root, ["planPath", "plan_path", "path"]) || readStr(rec, ["planPath", "path"]) || undefined,
		positiveControls: readList(controls?.positive ?? rec.positiveControls ?? rec.positive_controls),
		negativeControls: readList(controls?.negative ?? rec.negativeControls ?? rec.negative_controls),
		negativeLedgerChecked,
		lowPowerWarning,
	};
}

/** 从助手工具调用列表中提取所有实验方案审批卡数据。 */
export function extractStudyPlansFromTools(tools: readonly UIToolCall[]): StudyPlanDetails[] {
	return tools.flatMap((tool) => {
		const rec = asRec(tool.details);
		const match =
			STUDY_PLAN_TOOLS.has(tool.name) ||
			rec?.kind === STUDY_PLAN_CUSTOM_TYPE ||
			rec?.customType === STUDY_PLAN_CUSTOM_TYPE;
		if (!match) return [];
		const parsed = parseStudyPlanDetails(tool.details);
		return parsed ? [parsed] : [];
	});
}

const shortHash = (h: string) => (h.length > 12 ? h.slice(0, 12) : h);

function StudyPlanMetaGrid({ details }: { details: StudyPlanDetails }) {
	const t = useT();
	const modelText = details.multipleTesting
		? `${details.statisticalModel} · ${details.multipleTesting}`
		: details.statisticalModel;
	return (
		<dl className="v2-study-grid">
			<div>
				<dt>{t("message.v2.phase4.studyPlan.hypothesis")}</dt>
				<dd className="v2-study-hash">{details.hypothesisId}</dd>
			</div>
			<div>
				<dt>{t("message.v2.phase4.studyPlan.groups")}</dt>
				<dd className="v2-study-chips">
					{details.groups.length > 0
						? details.groups.map((g) => (
								<span
									key={g.name}
									className={`v2-study-chip${g.sampleSize > 0 && g.sampleSize < 3 ? " is-warn" : ""}`}
								>
									{g.name} (n={g.sampleSize})
								</span>
							))
						: "—"}
				</dd>
			</div>
			<div>
				<dt>{t("message.v2.phase4.studyPlan.covariates")}</dt>
				<dd>{details.covariates.length > 0 ? details.covariates.join(" · ") : "—"}</dd>
			</div>
			<div>
				<dt>{t("message.v2.phase4.studyPlan.model")}</dt>
				<dd>{modelText}</dd>
			</div>
			<div>
				<dt>{t("message.v2.phase4.studyPlan.thresholds")}</dt>
				<dd>{details.acceptanceThresholds.length > 0 ? details.acceptanceThresholds.join("；") : "—"}</dd>
			</div>
			{details.negativeLedgerChecked && (
				<div>
					<dt>{t("message.v2.phase4.studyPlan.ledgerChecked")}</dt>
					<dd>✓</dd>
				</div>
			)}
		</dl>
	);
}

function StudyPlanExtra({ details, cwd }: { details: StudyPlanDetails; cwd: string | null }) {
	const t = useT();
	const planHref = details.planPath ? localResourceHref(details.planPath) : undefined;
	const hasExtra =
		details.positiveControls.length > 0 || details.negativeControls.length > 0 || Boolean(planHref);
	if (!hasExtra) return null;
	const openPlan = () => {
		if (!planHref) return;
		useUiStore.getState().openResourcePreview({
			href: planHref,
			label: details.planPath,
			cwd: cwd ?? undefined,
			confineToCwd: true,
		});
	};
	return (
		<details className="v2-study-disclosure">
			<summary>{t("message.v2.phase4.studyPlan.controlsSummary")}</summary>
			<div className="v2-study-disclosure-body">
				{details.positiveControls.length > 0 && (
					<span>
						{t("message.v2.phase4.studyPlan.positiveControls")}: {details.positiveControls.join(", ")}
					</span>
				)}
				{details.negativeControls.length > 0 && (
					<span>
						{t("message.v2.phase4.studyPlan.negativeControls")}: {details.negativeControls.join(", ")}
					</span>
				)}
				{planHref && details.planPath && (
					<button type="button" className="v2-study-link" onClick={openPlan}>
						{t("message.v2.phase4.studyPlan.openPlanFile")}: {details.planPath}
					</button>
				)}
			</div>
		</details>
	);
}

/** Phase 4：实验与统计方案审批卡（`evidence_freeze_plan` / `pi-evidence:study-plan`）。 */
export function StudyPlanGateCard({ details }: { details: StudyPlanDetails }) {
	const t = useT();
	const sessionId = useSessionsStore((s) => s.activeSessionId);
	const cwd = useSessionsStore((s) => s.cwd);
	const [approving, setApproving] = useState(false);
	const [approved, setApproved] = useState(false);
	const fingerprint = shortHash(details.planSha256);

	const writeDraft = (
		text: string,
		toastKey: "message.v2.phase4.studyPlan.draftToast" | "message.v2.phase4.studyPlan.adjustToast",
	) => {
		useDraftStore.getState().updateDraft(sessionId ?? NEW_SESSION_DRAFT_KEY, (entry) => ({ ...entry, text }));
		window.dispatchEvent(new Event(COMPOSER_FOCUS_EVENT));
		pushToast("info", toastKey);
	};

	const handleApprove = async () => {
		if (approving || approved) return;
		const promptText = t("message.v2.phase4.studyPlan.approvePrompt", {
			id: details.hypothesisId,
			hash: fingerprint,
		});
		if (!sessionId || isDraftSessionId(sessionId)) {
			writeDraft(promptText, "message.v2.phase4.studyPlan.draftToast");
			setApproved(true);
			return;
		}
		setApproving(true);
		try {
			await getPi().prompt(sessionId, promptText);
			setApproved(true);
			pushToast("info", "message.v2.phase4.studyPlan.approveToast");
		} catch {
			writeDraft(promptText, "message.v2.phase4.studyPlan.draftToast");
		} finally {
			setApproving(false);
		}
	};

	const handleAdjust = () =>
		writeDraft(
			t("message.v2.phase4.studyPlan.adjustPrompt", { id: details.hypothesisId, hash: fingerprint }),
			"message.v2.phase4.studyPlan.adjustToast",
		);

	const approveLabel = approved
		? t("message.v2.phase4.studyPlan.approved")
		: approving
			? t("message.v2.phase4.studyPlan.approving")
			: t("message.v2.phase4.studyPlan.approve");

	return (
		<article className="v2-study-card" data-testid="study-plan-gate-card" data-plan-hash={fingerprint}>
			<header className="v2-study-head">
				<div className="v2-study-title-row">
					<h3 className="v2-study-title">{details.title ?? t("message.v2.phase4.studyPlan.defaultTitle")}</h3>
					<span className="v2-study-badge">{t("message.v2.phase4.studyPlan.badge")}</span>
				</div>
				<span className="v2-study-hash" title={details.planSha256} data-testid="study-plan-sha256">
					{t("message.v2.phase4.studyPlan.fingerprint")} {fingerprint}
				</span>
			</header>
			<StudyPlanMetaGrid details={details} />
			{details.lowPowerWarning && (
				<p className="v2-study-warn" role="status" data-testid="study-plan-low-power">
					{t("message.v2.phase4.studyPlan.lowPowerWarn")}
				</p>
			)}
			<StudyPlanExtra details={details} cwd={cwd} />
			<footer className="v2-study-actions">
				<button type="button" className="v2-study-btn" onClick={handleAdjust} data-testid="study-plan-adjust">
					{t("message.v2.phase4.studyPlan.adjust")}
				</button>
				<button
					type="button"
					className="v2-study-btn is-primary"
					disabled={approving || approved}
					onClick={() => void handleApprove()}
					data-testid="study-plan-approve"
				>
					{approveLabel}
				</button>
			</footer>
		</article>
	);
}
