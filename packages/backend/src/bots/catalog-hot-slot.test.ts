import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	computeHotSlotId,
	NSH_HOT_MANIFEST_FILENAME,
	NSH_HOT_MANIFEST_SIG_FILENAME,
} from "../nsh-host/nsh-updater-crypto";
import { bundledDigest, resolveActiveHotSlotBundledDirs, verifyBundledBotDigest } from "./catalog";

const realpathNative = realpathSync.native ?? realpathSync;
const roots: string[] = [];
const TEST_KEYS = generateKeyPairSync("ed25519");
const TEST_PUBLIC_PEM = TEST_KEYS.publicKey.export({ type: "spki", format: "pem" }).toString();
const TEST_PUBLIC_KEYS = Object.freeze({ v1: TEST_PUBLIC_PEM });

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
	options: {
		version?: string;
		seq?: number;
		bundleSha256?: string;
		slotIdOverride?: string;
		entrySha256?: string;
		manifestEntrySha256?: string;
		withHostManifest?: boolean;
		withSignedHotManifest?: boolean;
		corruptSignature?: boolean;
		writeHarnessAgents?: boolean;
		writeExtHarnessAgents?: boolean;
	} = {},
) {
	const version = options.version ?? "0.43.0";
	const seq = options.seq ?? 1798103055;
	const bundleSha256 = options.bundleSha256 ?? "039a1a8c".padEnd(64, "0");
	const entrySha256 = options.entrySha256 ?? "a".repeat(64);
	const slotId = options.slotIdOverride ?? computeHotSlotId(version, bundleSha256, seq);
	const slotDir = join(hotSlotsDir, "slots", slotId);
	mkdirSync(slotDir, { recursive: true });
	if (options.withHostManifest !== false) {
		writeFileSync(
			join(slotDir, "host-manifest.json"),
			JSON.stringify({
				schemaVersion: 1,
				entry: "nsh-host.mjs",
				entrySha256,
				agents: { "analysis.md": ANALYSIS_DIGEST },
				builtAt: "2026-12-25T00:00:00.000Z",
			}),
		);
	}
	if (options.withSignedHotManifest !== false) {
		const rawManifest = Buffer.from(
			JSON.stringify({
				schemaVersion: 1,
				version,
				seq,
				channel: "rolling",
				keyId: "v1",
				publishedAt: "2026-12-25T00:00:00.000Z",
				minShellVersion: "0.43.0",
				entry: "nsh-host.mjs",
				entrySha256: options.manifestEntrySha256 ?? entrySha256,
				bundle: {
					filename: `drone-nsh-core-${version}.tgz`,
					sha256: bundleSha256,
					bytes: 1024,
				},
				notes: "test",
			}),
			"utf8",
		);
		const sigBytes = sign(null, rawManifest, TEST_KEYS.privateKey);
		const sigB64 = options.corruptSignature
			? Buffer.from(sigBytes.map((b, i) => (i === 0 ? b ^ 0xff : b))).toString("base64")
			: sigBytes.toString("base64");
		writeFileSync(join(slotDir, NSH_HOT_MANIFEST_FILENAME), rawManifest);
		writeFileSync(join(slotDir, NSH_HOT_MANIFEST_SIG_FILENAME), `${sigB64}\n`);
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
	return { slotId, slotDir, harnessAgentsDir, extHarnessAgentsDir };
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

it("trusts bundled bots inside the single Ed25519-verified active hot-update slot", () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const appShippedDir = join(root, "app", "harness", "agents");
	mkdirSync(appShippedDir, { recursive: true });
	const hotSlotsDir = join(agentDir, "drone", "nsh", "hot-slots");
	const { slotId, harnessAgentsDir, extHarnessAgentsDir } = seedHotSlot(hotSlotsDir);
	writeHotSlotsState(hotSlotsDir, slotId);

	const bundled = {
		dir: appShippedDir,
		digests: { "analysis.md": ANALYSIS_DIGEST },
		hotSlotTrust: { agentDir, env: { DRONE_ACTIVE_HOT_SLOT: slotId }, publicKeys: TEST_PUBLIC_KEYS },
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
	const active = seedHotSlot(hotSlotsDir, { seq: 2, bundleSha256: "aaaaaaaa".padEnd(64, "a") });
	const prev = seedHotSlot(hotSlotsDir, { seq: 1, bundleSha256: "bbbbbbbb".padEnd(64, "b") });
	writeHotSlotsState(hotSlotsDir, active.slotId, prev.slotId);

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
		hotSlotTrust: { agentDir, env: {}, publicKeys: TEST_PUBLIC_KEYS },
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

it("rejects forged signatures, slotId/entrySha256 mismatches, and unsigned slots when not running from slot", () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const appShippedDir = join(root, "app", "harness", "agents");
	mkdirSync(appShippedDir, { recursive: true });
	const hotSlotsDir = join(agentDir, "drone", "nsh", "hot-slots");

	const forged = seedHotSlot(hotSlotsDir, {
		seq: 10,
		bundleSha256: "11111111".padEnd(64, "1"),
		corruptSignature: true,
	});
	writeHotSlotsState(hotSlotsDir, forged.slotId);
	expect(resolveActiveHotSlotBundledDirs(agentDir, appShippedDir, {}, TEST_PUBLIC_KEYS)).toEqual([]);

	const wrongSlotId = seedHotSlot(hotSlotsDir, {
		seq: 11,
		bundleSha256: "22222222".padEnd(64, "2"),
		slotIdOverride: "0.43.0-spoofed-slot",
	});
	writeHotSlotsState(hotSlotsDir, wrongSlotId.slotId);
	expect(resolveActiveHotSlotBundledDirs(agentDir, appShippedDir, {}, TEST_PUBLIC_KEYS)).toEqual([]);

	const wrongEntrySha = seedHotSlot(hotSlotsDir, {
		seq: 12,
		bundleSha256: "33333333".padEnd(64, "3"),
		entrySha256: "b".repeat(64),
		manifestEntrySha256: "c".repeat(64),
	});
	writeHotSlotsState(hotSlotsDir, wrongEntrySha.slotId);
	expect(resolveActiveHotSlotBundledDirs(agentDir, appShippedDir, {}, TEST_PUBLIC_KEYS)).toEqual([]);

	const unsigned = seedHotSlot(hotSlotsDir, {
		seq: 13,
		bundleSha256: "44444444".padEnd(64, "4"),
		withSignedHotManifest: false,
	});
	writeHotSlotsState(hotSlotsDir, unsigned.slotId);
	// F2: Ed25519 signature verification is mandatory even when primaryBundledDir is inside the slot.
	expect(resolveActiveHotSlotBundledDirs(agentDir, appShippedDir, {}, TEST_PUBLIC_KEYS)).toEqual([]);
	expect(resolveActiveHotSlotBundledDirs(agentDir, unsigned.harnessAgentsDir, {}, TEST_PUBLIC_KEYS)).toEqual(
		[],
	);

	// F2: Missing entrySha256 in signed manifest must fail closed instead of skipping host-manifest binding.
	const missingEntrySha = seedHotSlot(hotSlotsDir, {
		seq: 15,
		bundleSha256: "66666666".padEnd(64, "6"),
		manifestEntrySha256: "",
	});
	writeHotSlotsState(hotSlotsDir, missingEntrySha.slotId);
	expect(resolveActiveHotSlotBundledDirs(agentDir, appShippedDir, {}, TEST_PUBLIC_KEYS)).toEqual([]);
});

it("rejects traversal, Windows reserved names, mismatched DRONE_ACTIVE_HOT_SLOT, and intermediate symlinks", () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const appShippedDir = join(root, "app", "harness", "agents");
	mkdirSync(appShippedDir, { recursive: true });
	const hotSlotsDir = join(agentDir, "drone", "nsh", "hot-slots");

	const evilDir = join(hotSlotsDir, "evil", "harness", "agents");
	mkdirSync(evilDir, { recursive: true });
	writeFileSync(join(evilDir, "analysis.md"), ANALYSIS_CONTENT);
	for (const badSlot of ["../evil", "0.43.0.", "CON", "NUL.slot", "com1"]) {
		writeHotSlotsState(hotSlotsDir, badSlot);
		expect(resolveActiveHotSlotBundledDirs(agentDir, appShippedDir, {}, TEST_PUBLIC_KEYS)).toEqual([]);
	}

	const valid = seedHotSlot(hotSlotsDir, { seq: 14, bundleSha256: "55555555".padEnd(64, "5") });
	writeHotSlotsState(hotSlotsDir, valid.slotId);
	expect(
		resolveActiveHotSlotBundledDirs(
			agentDir,
			appShippedDir,
			{ DRONE_ACTIVE_HOT_SLOT: "0.43.0-other" },
			TEST_PUBLIC_KEYS,
		),
	).toEqual([]);

	const decoyParent = join(valid.slotDir, "decoy-harness");
	mkdirSync(join(decoyParent, "agents"), { recursive: true });
	writeFileSync(join(decoyParent, "agents", "analysis.md"), ANALYSIS_CONTENT);
	rmSync(join(valid.slotDir, "harness"), { recursive: true, force: true });
	symlinkSync(decoyParent, join(valid.slotDir, "harness"), "junction");
	const trustedAfterParentLink = resolveActiveHotSlotBundledDirs(
		agentDir,
		appShippedDir,
		{},
		TEST_PUBLIC_KEYS,
	);
	expect(trustedAfterParentLink).not.toContain(realpathNative(join(decoyParent, "agents")));
	expect(
		verifyBundledBotDigest(
			{
				dir: appShippedDir,
				digests: { "analysis.md": ANALYSIS_DIGEST },
				hotSlotTrust: { agentDir, env: {}, publicKeys: TEST_PUBLIC_KEYS },
			},
			join(valid.slotDir, "harness", "agents", "analysis.md"),
			ANALYSIS_DIGEST,
			"analysis",
		),
	).toMatchObject({ ok: false });
});

it("rejects external and unsigned directory symlinks pointing into shipped dirs (F2)", () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const appShippedDir = join(root, "app", "harness", "agents");
	mkdirSync(appShippedDir, { recursive: true });
	const hotSlotsDir = join(agentDir, "drone", "nsh", "hot-slots");
	mkdirSync(hotSlotsDir, { recursive: true });

	writeFileSync(join(appShippedDir, "analysis.md"), ANALYSIS_CONTENT);
	const evilWorkspaceBots = join(root, "workspace", ".agents", "bots");
	mkdirSync(join(root, "workspace", ".agents"), { recursive: true });
	symlinkSync(appShippedDir, evilWorkspaceBots, "junction");

	const uiStagingLink = join(hotSlotsDir, "ui-staging-agents");
	symlinkSync(appShippedDir, uiStagingLink, "junction");

	const unsignedSlotDir = join(hotSlotsDir, "slots", "0.99.0-unsigned");
	mkdirSync(unsignedSlotDir, { recursive: true });
	symlinkSync(join(root, "app", "harness"), join(unsignedSlotDir, "harness"), "junction");

	const bundled = {
		dir: appShippedDir,
		digests: { "analysis.md": ANALYSIS_DIGEST },
		hotSlotTrust: { agentDir, env: {}, publicKeys: TEST_PUBLIC_KEYS },
	};
	expect(
		verifyBundledBotDigest(bundled, join(evilWorkspaceBots, "analysis.md"), ANALYSIS_DIGEST, "analysis"),
	).toMatchObject({ ok: false });
	expect(
		verifyBundledBotDigest(bundled, join(uiStagingLink, "analysis.md"), ANALYSIS_DIGEST, "analysis"),
	).toMatchObject({ ok: false });
	expect(
		verifyBundledBotDigest(
			bundled,
			join(unsignedSlotDir, "harness", "agents", "analysis.md"),
			ANALYSIS_DIGEST,
			"analysis",
		),
	).toMatchObject({ ok: false });
});
