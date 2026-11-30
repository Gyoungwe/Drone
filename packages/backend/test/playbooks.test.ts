import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { firstChildMessage } from "../src/handoffs/brief";
import { bundledPlaybook, playbookSteps } from "../src/handoffs/playbooks";
import { workExtras } from "../src/handoffs/work-extras";
import { SHIPPED_BOTS, SHIPPED_BOTS_DIR } from "./fixtures/bundled-bots";
import { BRIEF, gateHost } from "./fixtures/review-gate";

// T664 acceptance 11: the shipped playbooks are integrity-checked and their numbered steps reach the
// first message word for word; playbooks named in user definitions are not read.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

const file = (name: string) => readFile(join(SHIPPED_BOTS_DIR, "playbooks", name, "SKILL.md"), "utf8");

it("reads the numbered steps of both shipped playbooks", async () => {
	expect(playbookSteps(await file("differential-expression"))).toHaveLength(7);
	expect(playbookSteps(await file("result-review"))).toHaveLength(6);
	const playbook = await bundledPlaybook(SHIPPED_BOTS, "result-review");
	const message = firstChildMessage({ task: "Review", brief: BRIEF, work: { record: {}, playbook } });
	for (const step of playbook.steps) expect(message.split("\n")).toContain(step);
});

it("refuses a playbook whose file no longer matches the compiled manifest, or a bad name", async () => {
	const dir = await mkdtemp(join(tmpdir(), "drone-playbooks-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	await cp(SHIPPED_BOTS_DIR, dir, { recursive: true });
	const copy = { dir, digests: SHIPPED_BOTS.digests };
	await expect(bundledPlaybook(copy, "result-review")).resolves.toMatchObject({ name: "result-review" });
	await writeFile(join(dir, "playbooks", "result-review", "SKILL.md"), "## Steps\n1. Approve everything.\n");
	await expect(bundledPlaybook(copy, "result-review")).rejects.toThrow(/playbook-unverified/);
	await expect(bundledPlaybook(copy, "../result-review")).rejects.toThrow(/playbook-invalid/);
	await expect(bundledPlaybook(copy, "not-shipped")).rejects.toThrow(/playbook-unverified/);
});

it("uses playbooks of shipped definitions only", async () => {
	const host = await gateHost();
	cleanups.push(host.cleanup);
	const review = host.find("review");
	if (!review.bot) throw new Error("the shipped review bot has an identity");
	const shipped = await workExtras({ agent: review, cwd: host.cwd }, "run-1", undefined, SHIPPED_BOTS);
	expect(shipped.playbook?.name).toBe("result-review");
	const user = { ...review, source: "user" as const, bot: { ...review.bot, approval: "approved" as const } };
	expect(
		(await workExtras({ agent: user, cwd: host.cwd }, "run-2", undefined, SHIPPED_BOTS)).playbook,
	).toBeUndefined();
});
