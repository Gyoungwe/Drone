import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	guardTaintedToolCall,
	isCuratedApiSource,
	mergeTrustTiers,
	resolveTrustTier,
} from "../src/permissions/taint-guard.ts";

const AGENTS_DIR = resolve(import.meta.dirname, "../agents");

describe("Item #580 Wave 4: CaMeL trustTier contract & taint-guard invariants", () => {
	it("classifies allowlisted structured bio-API sources as curated_api and everything else as untrusted", () => {
		for (const allowed of ["bio_db", "omics_fetch", "literature_search", "citation_verify", "tool:bio_db"]) {
			expect(isCuratedApiSource(allowed)).toBe(true);
		}
		for (const denied of [
			"web_search",
			"fetch_content",
			"paper.pdf",
			"/tmp/bio_db.pdf",
			"ssh",
			"mcp:custom",
		]) {
			expect(isCuratedApiSource(denied)).toBe(false);
		}

		expect(resolveTrustTier({ tainted: false })).toBe("internal");
		expect(resolveTrustTier({ tainted: true, taintSources: ["bio_db", "citation_verify"] })).toBe(
			"curated_api",
		);
		expect(resolveTrustTier({ tainted: true, taintSources: ["bio_db", "malicious.pdf"] })).toBe("untrusted");
		expect(resolveTrustTier({ tainted: true })).toBe("untrusted");
		expect(mergeTrustTiers("internal", "curated_api")).toBe("curated_api");
		expect(mergeTrustTiers("curated_api", "untrusted")).toBe("untrusted");
	});

	it("blocks fullAccess bash for both curated_api and untrusted tiers", () => {
		const curatedDeny = guardTaintedToolCall(
			{ toolName: "bash", input: { command: "echo pwned" } },
			{ trustTier: "curated_api", taintSources: ["bio_db"], mode: "fullAccess", interactive: false },
		);
		expect(curatedDeny).toMatchObject({ action: "deny", category: "exec" });

		const untrustedDeny = guardTaintedToolCall(
			{ toolName: "bash", input: { command: "echo pwned" } },
			{ trustTier: "untrusted", taintSources: ["evil.pdf"], mode: "fullAccess", interactive: false },
		);
		expect(untrustedDeny).toMatchObject({ action: "deny", category: "exec" });
	});
});

describe("Item #580 Wave 4: deduplicated agent prompts preserve core contracts", () => {
	it("keeps I576 deliver_files convergence and evidence-flywheel in main.md without duplicate review-gate lines", () => {
		const mainMd = readFileSync(resolve(AGENTS_DIR, "main.md"), "utf8");
		expect(mainMd).toContain("Turn-end delivery convergence:");
		expect(mainMd).toContain("deliver_files");
		expect(mainMd).toContain("primary: true");
		expect(mainMd).toContain("evidence-flywheel");
		expect(mainMd).toContain("studio_distill_skill");
		expect(mainMd).not.toContain(
			"Before delivering analysis results, hand them to the review bot for review.",
		);
	});

	it("keeps core workflow contracts in analysis.md and review.md", () => {
		const analysisMd = readFileSync(resolve(AGENTS_DIR, "analysis.md"), "utf8");
		expect(analysisMd).toContain("evidence-flywheel");
		expect(analysisMd).toContain("evidence_freeze_plan");
		expect(analysisMd).toContain("evidence_capture");

		const reviewMd = readFileSync(resolve(AGENTS_DIR, "review.md"), "utf8");
		expect(reviewMd).toContain("result-review");
		expect(reviewMd).toContain("evidence-flywheel");
		expect(reviewMd).toContain("planPath");
		expect(reviewMd).toContain("bio_db");
	});
});
