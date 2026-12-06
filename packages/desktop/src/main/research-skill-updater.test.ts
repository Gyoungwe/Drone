import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: { isPackaged: false, relaunch: vi.fn(), exit: vi.fn() } }));

const {
	checkResearchSkillUpdates,
	configureResearchSkillUpdater,
	getResearchSkillStatus,
	onResearchSkillUpdateState,
} = await import("./research-skill-updater");

const roots: string[] = [];
afterEach(() => {
	vi.unstubAllGlobals();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("reports initial uninstalled status without touching the network", () => {
	const root = mkdtempSync(join(tmpdir(), "research-skill-status-"));
	roots.push(root);
	configureResearchSkillUpdater({ agentDir: join(root, "agent"), userDataDir: join(root, "user") });
	const status = getResearchSkillStatus();
	expect(status.phase).toBe("idle");
	if (status.phase === "idle") {
		expect(status.packs.map((p) => p.id)).toEqual([
			"nature",
			"scientific",
			"anthropic-office",
			"openai-bio",
			"bioskills",
		]);
		expect(status.packs.every((p) => p.installedCommit === null && p.skillCount === 0)).toBe(true);
	}
});

it("checks the five official sources and reports available when not yet installed", async () => {
	const root = mkdtempSync(join(tmpdir(), "research-skill-update-"));
	roots.push(root);
	configureResearchSkillUpdater({ agentDir: join(root, "agent"), userDataDir: join(root, "user") });
	const fetch = vi.fn(async (url: string) => ({
		ok: true,
		status: 200,
		json: async () => ({
			sha: url.includes("nature-skills") ? "1".repeat(40) : "2".repeat(40),
		}),
	}));
	vi.stubGlobal("fetch", fetch);
	const states: string[] = [];
	const unsub = onResearchSkillUpdateState((state) => states.push(state.phase));
	try {
		await checkResearchSkillUpdates();
		expect(states.at(-2)).toBe("checking");
		expect(states.at(-1)).toBe("available");
		expect(fetch).toHaveBeenCalledTimes(5);
	} finally {
		unsub();
	}
});

it("falls back to the public commit feed when GitHub API rate limits the desktop", async () => {
	const root = mkdtempSync(join(tmpdir(), "research-skill-update-feed-"));
	roots.push(root);
	configureResearchSkillUpdater({ agentDir: join(root, "agent"), userDataDir: join(root, "user") });
	const fetch = vi.fn(async (url: string) => {
		if (url.includes("api.github.com")) return { ok: false, status: 403 };
		const sha = url.includes("nature-skills") ? "3".repeat(40) : "4".repeat(40);
		return {
			ok: true,
			status: 200,
			text: async () => `<entry><id>tag:github.com,2008:Grit::Commit/${sha}</id></entry>`,
		};
	});
	vi.stubGlobal("fetch", fetch);
	const states: string[] = [];
	const unsub = onResearchSkillUpdateState((state) => states.push(state.phase));
	try {
		await checkResearchSkillUpdates();
		expect(states.at(-1)).toBe("available");
		expect(fetch).toHaveBeenCalledTimes(10);
	} finally {
		unsub();
	}
});
