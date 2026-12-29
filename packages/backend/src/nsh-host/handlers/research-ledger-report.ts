import type {
	EvidenceFourFacts,
	FindingFreshnessEval,
	FindingHumanReview,
	HumanReviewValidity,
	ResearchLedgerFinding,
	ResearchLedgerSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";

function escapeMdCell(value: string | undefined): string {
	if (!value) return "—";
	return value.replaceAll("|", "\\|").replaceAll(/\r?\n/g, " ").trim() || "—";
}

function formatVerdictLabel(verdict: ResearchLedgerSnapshot["currentVerdict"]): string {
	if (verdict === "signal_detected") return "SIGNAL DETECTED";
	if (verdict === "no_signal_detected") return "NO SIGNAL DETECTED";
	return "NOT TESTED";
}

function formatFourFactsCell(facts: EvidenceFourFacts | undefined): string {
	if (!facts) return "—";
	return `exec:${facts.execution}, art:${facts.artifact}, domain:${facts.domainCheck}, expl:${facts.explanation}`;
}

function formatFreshnessCell(
	finding: ResearchLedgerFinding,
	evalInfo: FindingFreshnessEval | undefined,
): string {
	if (!evalInfo) return "—";
	const parts: string[] = [`file:${evalInfo.fileFreshness}`, `scope:${evalInfo.scopeStatus}`];
	if (evalInfo.changedFiles.length > 0) parts.push(`changed:${evalInfo.changedFiles.join(",")}`);
	if (evalInfo.missingFiles.length > 0) parts.push(`missing:${evalInfo.missingFiles.join(",")}`);
	if (evalInfo.scopeDiffSummary) parts.push(evalInfo.scopeDiffSummary);
	if (evalInfo.scopeStatus === "waived" && finding.scopeWaiver) {
		parts.push(`waived v${finding.scopeWaiver.forScopeVersion}: ${finding.scopeWaiver.reason}`);
	}
	return parts.join("; ");
}

function formatHumanReviewCell(
	review: FindingHumanReview | undefined,
	validity: HumanReviewValidity | undefined,
): string {
	if (!review || (!review.dataVerified && !review.interpretationEndorsed)) {
		return review?.note ? `Unreviewed (note: ${review.note})` : "Unreviewed";
	}
	const isInvalidated = validity !== undefined && validity !== "current";
	const marks: string[] = [];
	if (review.dataVerified) {
		marks.push(isInvalidated ? "Data verified [NEEDS RECHECK]" : "Data verified [current]");
	}
	if (review.interpretationEndorsed) {
		marks.push(
			isInvalidated ? "Interpretation endorsed [NEEDS RECHECK]" : "Interpretation endorsed [current]",
		);
	}
	const prefix = isInvalidated ? `INVALIDATED (${validity}): ` : "";
	const suffix = review.note ? ` (note: ${review.note})` : "";
	return `${prefix}${marks.join("; ")}${suffix}`;
}

function renderReportTables(snapshot: ResearchLedgerSnapshot): string[] {
	const lines: string[] = [
		"## Hypotheses",
		"",
		"| ID | Status | Statement | Independent Unit | Rejection Reason |",
		"| --- | --- | --- | --- | --- |",
	];
	for (const h of snapshot.hypotheses) {
		lines.push(
			`| ${escapeMdCell(h.id)} | ${escapeMdCell(h.status)} | ${escapeMdCell(h.statement)} | ${escapeMdCell(h.independentUnit)} | ${escapeMdCell(h.rejectionReason)} |`,
		);
	}
	lines.push(
		"",
		"## Findings",
		"",
		"| ID | Hypothesis | Class | Claim | Four Facts | Freshness & Scope | Human Review | Statistical Summary | Citations |",
		"| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
	);
	for (const f of snapshot.findings) {
		const citeText =
			f.citations.length > 0
				? f.citations
						.map(
							(c) =>
								`${c.refId} [${c.validationStatus}${c.matchedPage !== undefined ? `, p.${c.matchedPage}` : ""}]`,
						)
						.join("; ")
				: "—";
		const freshnessCell = formatFreshnessCell(f, snapshot.freshnessByFindingId?.[f.id]);
		const reviewCell = formatHumanReviewCell(f.humanReview, snapshot.humanReviewValidityByFindingId?.[f.id]);
		lines.push(
			`| ${escapeMdCell(f.id)} | ${escapeMdCell(f.hypothesisId)} | ${escapeMdCell(f.verdictClass)} | ${escapeMdCell(f.claim)} | ${escapeMdCell(formatFourFactsCell(f.facts))} | ${escapeMdCell(freshnessCell)} | ${escapeMdCell(reviewCell)} | ${escapeMdCell(f.statisticalSummary)} | ${escapeMdCell(citeText)} |`,
		);
	}
	lines.push(
		"",
		"## Null-First Controls",
		"",
		"| ID | Hypothesis | Independent Unit | Method | Permutations | Empirical p | MDE | Passed |",
		"| --- | --- | --- | --- | --- | --- | --- | --- |",
	);
	for (const n of snapshot.nullChecks) {
		lines.push(
			`| ${escapeMdCell(n.id)} | ${escapeMdCell(n.hypothesisId)} | ${escapeMdCell(n.independentUnit)} | ${escapeMdCell(n.method)} | ${n.permutations} | ${n.empiricalP ?? "—"} | ${escapeMdCell(n.mdeSummary)} | ${n.passed ? "yes" : "no"} |`,
		);
	}
	lines.push("");
	return lines;
}

export function renderDiscoveryReportMarkdown(snapshot: ResearchLedgerSnapshot): string {
	const unit =
		snapshot.nullChecks.find((n) => n.independentUnit)?.independentUnit ??
		snapshot.hypotheses.find((h) => h.independentUnit)?.independentUnit ??
		"Not recorded";
	const planRef = snapshot.hypotheses.find((h) => h.planSha256)?.planSha256;
	const registration = planRef ? `Pre-registered (planSha256: ${planRef})` : "Post-hoc / Exploratory";
	const nullSummary =
		snapshot.nullChecks.length > 0
			? snapshot.nullChecks
					.map(
						(n) =>
							`${n.id} ${n.method} (${n.permutations} perms${n.empiricalP !== undefined ? `, p=${n.empiricalP}` : ""}${n.mdeSummary ? `, MDE: ${n.mdeSummary}` : ""}, ${n.passed ? "PASS" : "FAIL"})`,
					)
					.join("; ")
			: "None recorded";
	const testsExamined = `${snapshot.hypotheses.length} hypotheses, ${snapshot.findings.length} findings, ${snapshot.nullChecks.length} null checks`;
	const scope = snapshot.activeScope;
	const scopeLine = scope
		? `v${scope.scopeVersion} — ${scope.cohortLabel}${scope.comparisonSpec ? ` (${scope.comparisonSpec})` : ""}`
		: "Unscoped";

	const lines: string[] = [
		`> **SCIENTIFIC VERDICT: ${formatVerdictLabel(snapshot.currentVerdict)}**`,
		`> - **Active Research Scope**: ${scopeLine}`,
		`> - **Independent Statistical Unit**: ${unit}`,
		`> - **Pre-registered vs Post-hoc**: ${registration}`,
		`> - **Null-First Control**: ${nullSummary}`,
		`> - **Tests Examined**: ${testsExamined}`,
	];
	if (snapshot.pendingScopeChange) {
		const pending = [
			...snapshot.pendingScopeChange.changedFiles,
			...snapshot.pendingScopeChange.addedFiles,
			...snapshot.pendingScopeChange.removedFiles,
		];
		lines.push(`> - **Pending Disk Scope Change**: ${pending.slice(0, 6).join(", ")}`);
	}
	lines.push("", "# Research Discovery Report", "");
	if (snapshot.verdictRationale) {
		lines.push(`**Verdict Rationale**: ${snapshot.verdictRationale}`, "");
	}
	if (snapshot.currentVerdict === "no_signal_detected") {
		lines.push(
			"## What the Data Rules Out",
			snapshot.verdictRationale ?? "No statistically supported signal passed the Null-First control.",
			"",
			"## Minimum Detectable Effect (MDE) & Recommendations",
			snapshot.nullChecks.find((n) => n.mdeSummary)?.mdeSummary ??
				"Estimate MDE for the locked independent statistical unit before increasing sample size or reducing technical variance.",
			"",
		);
	}
	lines.push(...renderReportTables(snapshot));
	return lines.join("\n");
}
