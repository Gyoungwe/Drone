import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { bundledDigest, resolveActiveHotSlotBundledDirs, verifyBundledBotDigest } from "./catalog";

const realpathNative = realpathSync.native ?? realpathSync;
const roots: string[] = [];

afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
	const dir = realpathNative(mkdtempSync(join(tmpdir(), "drone-hot-slot-bot-")));
	roots.push(dir);
	return dir;
}

const ANALYSIS_CONTENT = "---\nid: analysis\nname: analysis\n---\nAnalysis prompt.\n";
const ANALYSIS_DIGEST = bundledDigest(ANALYSIS_CONTENT);

function seedHotSlot(
	hotSlotsDir: string,
	slotId: string,
	options: {
		withHostManifest?: boolean;
		withSignedHotManifest?: boolean;
		writeHarnessAgents?: boolean;
		writeExtHarnessAgents?: boolean;
	} = {},
) {
	const slotDir = join(hotSlotsDir, "slots", slotId);
	mkdirSync(slotDir, { recursive: true });
	if (options.withHostManifest !== false) {
		writeFileSync(
			join(slotDir, "host-manifest.json"),
			JSON.stringify({
				schemaVersion: 1,
				entry: "nsh-host.mjs",
				entrySha256: "a".repeat(64),
				agents: { "analysis.md": ANALYSIS_DIGEST },
				builtAt: "2026-12-25T00:00:00.000Z",
			}),
		);
	}
	if (options.withSignedHotManifest !== false) {
		writeFileSync(join(slotDir, "nsh-hot-manifest.json"), JSON.stringify({ version: "0.43.0", seq: 1 }));
		writeFileSync(join(slotDir, "nsh-hot-manifest.sig"), "c2lnbmF0dXJl\n");
	}
	const harnessAgentsDir = join(slotDir, "harness", "agents");
	const extHarnessAgentsDir = join(
		slotDir,
		"extension-packages",
		"node_modules",
		"@gyoungwe",
		"drone-harness",
		"agents",
	);
	if (options.writeHarnessAgents !== false) {
		mkdirSync(harnessAgentsDir, { recursive: true });
		writeFileSync(join(harnessAgentsDir, "analysis.md"), ANALYSIS_CONTENT);
	}
	if (options.writeExtHarnessAgents !== false) {
		mkdirSync(extHarnessAgentsDir, { recursive: true });
		writeFileSync(join(extHarnessAgentsDir, "analysis.md"), ANALYSIS_CONTENT);
	}
	return { slotDir, harnessAgentsDir, extHarnessAgentsDir };
}

function writeHotSlotsState(
	hotSlotsDir: string,
	activeSlot: string | null,
	previousSlot: string | null = null,
) {
	mkdirSync(hotSlotsDir, { recursive: true });
	writeFileSync(
		join(hotSlotsDir, "state.json"),
		JSON.stringify({ schemaVersion: 1, activeSlot, previousSlot }),
	);
}

it("trusts bundled bots inside the single verified active hot-update slot", () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const appShippedDir = join(root, "app", "harness", "agents");
	mkdirSync(appShippedDir, { recursive: true });
	const hotSlotsDir = join(agentDir, "drone", "nsh", "hot-slots");
	const slotId = "0.43.0-seq1798103055-039a1a8c";
	const { harnessAgentsDir, extHarnessAgentsDir } = seedHotSlot(hotSlotsDir, slotId);
	writeHotSlotsState(hotSlotsDir, slotId);

	const bundled = {
		dir: appShippedDir,
		digests: { "analysis.md": ANALYSIS_DIGEST },
		hotSlotTrust: { agentDir, env: { DRONE_ACTIVE_HOT_SLOT: slotId } },
	};
	expect(
		verifyBundledBotDigest(bundled, join(harnessAgentsDir, "analysis.md"), ANALYSIS_DIGEST, "analysis"),
	).toEqual({ ok: true });
	expect(
		verifyBundledBotDigest(bundled, join(extHarnessAgentsDir, "analysis.md"), ANALYSIS_DIGEST, "analysis"),
	).toEqual({ ok: true });

	// 1-byte tamper inside the active slot still fails closed.
	writeFileSync(join(extHarnessAgentsDir, "analysis.md"), `${ANALYSIS_CONTENT}\n`);
	expect(
		verifyBundledBotDigest(bundled, join(extHarnessAgentsDir, "analysis.md"), ANALYSIS_DIGEST, "analysis"),
	).toMatchObject({ ok: false });
});

it("rejects inactive slots, ui-staging, arbitrary hot-slots paths, and assistant-written .agents/bots", () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const appShippedDir = join(root, "app", "harness", "agents");
	mkdirSync(appShippedDir, { recursive: true });
	const hotSlotsDir = join(agentDir, "drone", "nsh", "hot-slots");
	const activeId = "0.43.0-seq2-aaaa";
	const previousId = "0.43.0-seq1-bbbb";
	seedHotSlot(hotSlotsDir, activeId);
	const prev = seedHotSlot(hotSlotsDir, previousId);
	writeHotSlotsState(hotSlotsDir, activeId, previousId);

	const uiStaging = join(hotSlotsDir, "ui-staging", "harness", "agents");
	mkdirSync(uiStaging, { recursive: true });
	writeFileSync(join(uiStaging, "analysis.md"), ANALYSIS_CONTENT);

	const assistantBots = join(root, "workspace", ".agents", "bots");
	mkdirSync(assistantBots, { recursive: true });
	writeFileSync(join(assistantBots, "analysis.md"), ANALYSIS_CONTENT);

	const userBots = join(agentDir, "agents");
	mkdirSync(userBots, { recursive: true });
	writeFileSync(join(userBots, "analysis.md"), ANALYSIS_CONTENT);

	const bundled = {
		dir: appShippedDir,
		digests: { "analysis.md": ANALYSIS_DIGEST },
		hotSlotTrust: { agentDir, env: {} },
	};

	expect(
		verifyBundledBotDigest(bundled, join(prev.harnessAgentsDir, "analysis.md"), ANALYSIS_DIGEST, "analysis"),
	).toMatchObject({ ok: false });
	expect(
		verifyBundledBotDigest(bundled, join(uiStaging, "analysis.md"), ANALYSIS_DIGEST, "analysis"),
	).toMatchObject({ ok: false });
	expect(
		verifyBundledBotDigest(bundled, join(assistantBots, "analysis.md"), ANALYSIS_DIGEST, "analysis"),
	).toMatchObject({ ok: false });
	expect(
		verifyBundledBotDigest(bundled, join(userBots, "analysis.md"), ANALYSIS_DIGEST, "analysis"),
	).toMatchObject({ ok: false });
});

it("rejects forged state.json traversal, mismatched DRONE_ACTIVE_HOT_SLOT, unsigned slots, and directory symlink escapes", () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const appShippedDir = join(root, "app", "harness", "agents");
	mkdirSync(appShippedDir, { recursive: true });
	const hotSlotsDir = join(agentDir, "drone", "nsh", "hot-slots");

	// 1. Path traversal in state.json activeSlot
	const evilDir = join(hotSlotsDir, "evil", "harness", "agents");
	mkdirSync(evilDir, { recursive: true });
	writeFileSync(join(evilDir, "analysis.md"), ANALYSIS_CONTENT);
	writeHotSlotsState(hotSlotsDir, "../evil");
	expect(resolveActiveHotSlotBundledDirs(agentDir, appShippedDir, {})).toEqual([]);
	expect(
		verifyBundledBotDigest(
			{
				dir: appShippedDir,
				digests: { "analysis.md": ANALYSIS_DIGEST },
				hotSlotTrust: { agentDir, env: {} },
			},
			join(evilDir, "analysis.md"),
			ANALYSIS_DIGEST,
			"analysis",
		),
	).toMatchObject({ ok: false });

	// 2. Unsigned slot (missing nsh-hot-manifest.sig) when host is not running from that slot
	const unsignedId = "0.43.0-unsigned";
	const unsigned = seedHotSlot(hotSlotsDir, unsignedId, { withSignedHotManifest: false });
	writeHotSlotsState(hotSlotsDir, unsignedId);
	expect(resolveActiveHotSlotBundledDirs(agentDir, appShippedDir, {})).toEqual([]);
	// When the host itself IS running from that slot (bundled.dir inside slot), host-manifest.json suffices.
	expect(resolveActiveHotSlotBundledDirs(agentDir, unsigned.harnessAgentsDir, {})).toContain(
		realpathNative(unsigned.extHarnessAgentsDir),
	);

	// 3. Mismatched DRONE_ACTIVE_HOT_SLOT env
	const validId = "0.43.0-valid";
	const valid = seedHotSlot(hotSlotsDir, validId);
	writeHotSlotsState(hotSlotsDir, validId);
	expect(
		resolveActiveHotSlotBundledDirs(agentDir, appShippedDir, { DRONE_ACTIVE_HOT_SLOT: "0.43.0-other" }),
	).toEqual([]);

	// 4. Directory symlink / junction escape inside active slot
	const escapedDir = join(root, "escaped-agents");
	mkdirSync(escapedDir, { recursive: true });
	writeFileSync(join(escapedDir, "analysis.md"), ANALYSIS_CONTENT);
	rmSync(valid.harnessAgentsDir, { recursive: true, force: true });
	symlinkSync(escapedDir, valid.harnessAgentsDir, "junction");
	const trusted = resolveActiveHotSlotBundledDirs(agentDir, appShippedDir, {});
	expect(trusted).not.toContain(realpathNative(escapedDir));
	expect(
		verifyBundledBotDigest(
			{
				dir: appShippedDir,
				digests: { "analysis.md": ANALYSIS_DIGEST },
				hotSlotTrust: { agentDir, env: {} },
			},
			join(valid.harnessAgentsDir, "analysis.md"),
			ANALYSIS_DIGEST,
			"analysis",
		),
	).toMatchObject({ ok: false });
});
