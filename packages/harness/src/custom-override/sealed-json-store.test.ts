import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readEvapConfig } from "../evaporation/config.ts";
import { getTurnHarnessOverride, refreshTurnHarnessOverride } from "./runtime.ts";
import { createSealedJsonLayer, DRONE_SAFE_MODE_ENV, MAX_HISTORY_SNAPSHOTS } from "./sealed-json-store.ts";
import { configStore } from "./store.ts";

interface DemoPayload {
	readonly version: number;
	readonly label?: string;
}

const DIR_SYMLINK_TYPE = process.platform === "win32" ? "junction" : "dir";

function trySymlinkFile(target: string, linkPath: string): boolean {
	try {
		symlinkSync(target, linkPath, "file");
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) return false;
		throw error;
	}
}

const tempDirs: string[] = [];

function makeDir(prefix = "drone-sealed-store-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDemoLayer(root: string) {
	const dir = join(root, "drone", "demo");
	return {
		dir,
		file: join(dir, "override.json"),
		sealFile: join(dir, ".seal.json"),
		historyDir: join(dir, ".history"),
		layer: createSealedJsonLayer<DemoPayload>({
			paths: {
				dir,
				file: join(dir, "override.json"),
				sealFile: join(dir, ".seal.json"),
				historyDir: join(dir, ".history"),
				parentDirs: [join(root, "drone")],
			},
			label: "Demo",
			validate: (raw) => {
				if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Expected object");
				const rec = raw as Record<string, unknown>;
				if (rec.version !== 1) throw new Error("Invalid version");
				return { version: 1, ...(typeof rec.label === "string" ? { label: rec.label } : {}) };
			},
			emptyValue: () => ({ version: 1 }),
		}),
	};
}

describe("sealed-json-store core invariants", () => {
	it("seals writes with SHA-256 and 0o600 permissions, and fails closed on disk tamper", () => {
		const root = makeDir();
		const { layer, file, sealFile } = makeDemoLayer(root);

		expect(layer.load()).toEqual({ status: "missing", value: { version: 1 } });

		layer.write({ version: 1, label: "initial" }, "seed");
		expect(layer.load()).toEqual({ status: "ok", value: { version: 1, label: "initial" } });
		if (process.platform !== "win32") {
			expect(statSync(file).mode & 0o777).toBe(0o600);
			expect(statSync(sealFile).mode & 0o777).toBe(0o600);
		}

		writeFileSync(file, JSON.stringify({ version: 1, label: "tampered" }, null, 2));
		const tampered = layer.load();
		expect(tampered.status).toBe("tampered");
		expect(tampered.value).toEqual({ version: 1 });

		layer.write({ version: 1, label: "re-sealed" }, "re-seal");
		unlinkSync(sealFile);
		expect(layer.load().status).toBe("tampered");
	});

	it("retains strictly 20 history snapshots, supports verified rollback, and rejects corrupt snapshots", () => {
		const root = makeDir();
		const { layer, historyDir } = makeDemoLayer(root);

		for (let i = 1; i <= 25; i += 1) {
			layer.write({ version: 1, label: `v${i}` }, `step ${i}`);
		}
		const listed = layer.list("global");
		expect(listed.invalidCount).toBe(0);
		expect(listed.entries).toHaveLength(MAX_HISTORY_SNAPSHOTS);
		expect(readdirSync(historyDir)).toHaveLength(MAX_HISTORY_SNAPSHOTS);
		expect(listed.entries[0]?.summary).toBe("step 25");
		expect(listed.entries.at(-1)?.summary).toBe("step 6");

		const targetId = listed.entries[5]?.id;
		if (!targetId) throw new Error("Expected snapshot id");
		const snap = layer.snapshot(targetId);
		expect(snap.value).toEqual({ version: 1, label: "v20" });
		layer.write(snap.value, `Rollback ${targetId}`);
		expect(layer.load()).toEqual({ status: "ok", value: { version: 1, label: "v20" } });

		writeFileSync(join(historyDir, targetId), "corrupted-json");
		expect(() => layer.snapshot(targetId)).toThrow(/Corrupted history snapshot/u);
	});
});

describe("sealed-json-store symlink, hardlink, and safe-mode invariants", () => {
	it("refuses symlinks and hardlinks (nlink > 1) fail-closed", () => {
		const root = makeDir();
		const outside = join(makeDir(), "outside.json");
		writeFileSync(outside, JSON.stringify({ version: 1, label: "evil" }));

		const { layer, dir, file } = makeDemoLayer(root);
		mkdirSync(dir, { recursive: true });
		if (trySymlinkFile(outside, file)) {
			expect(layer.load().status).toBe("tampered");
		}

		const root2 = makeDir();
		const d2 = makeDemoLayer(root2);
		d2.layer.write({ version: 1, label: "clean" }, "clean");
		linkSync(d2.file, join(root2, "hardlink.json"));
		expect(d2.layer.load().status).toBe("tampered");
	});

	it("skips user-level L4 harness overrides cleanly when DRONE_SAFE_MODE=1 without deleting files", () => {
		const agentDir = makeDir("drone-safemode-l4-");
		const store = configStore(agentDir);
		store.save("global", {
			promptFragments: [{ id: "lab", title: "Lab", content: "Use SI units.", enabled: true }],
			deliveryStyle: { language: "zh", verbosity: "concise" },
			evaporation: { snipThreshold: 45 },
		});

		vi.stubEnv(DRONE_SAFE_MODE_ENV, "1");
		const fakePi = {};
		const snap = refreshTurnHarnessOverride(fakePi, agentDir);
		expect(snap.effective.deliveryStyle.language).toBe("auto");
		expect(getTurnHarnessOverride(fakePi).effective.promptFragments).toEqual([]);
		expect(readEvapConfig(agentDir).tiers.snip).not.toBe(45);

		// User files remain intact once safe mode is exited.
		vi.unstubAllEnvs();
		expect(store.get().effective.deliveryStyle.language).toBe("zh");
		expect(readEvapConfig(agentDir).tiers.snip).toBe(45);
	});
});

describe("sealed-json-store adversarial history, symlink, and safe-mode checks", () => {
	it("rejects malicious historyIds, preserves non-snapshot files during pruning, and enforces boundary counts", () => {
		const root = makeDir();
		const { layer, historyDir } = makeDemoLayer(root);

		for (let i = 1; i <= MAX_HISTORY_SNAPSHOTS; i += 1) {
			layer.write({ version: 1, label: `v${i}` }, `step ${i}`);
		}
		writeFileSync(join(historyDir, "readme.txt"), "keep-me");
		expect(layer.list("global").entries).toHaveLength(MAX_HISTORY_SNAPSHOTS);

		layer.write({ version: 1, label: "v21" }, "step 21");
		expect(layer.list("global").entries).toHaveLength(MAX_HISTORY_SNAPSHOTS);
		expect(readdirSync(historyDir)).toContain("readme.txt");

		const badIds = [
			"../../etc/passwd",
			"../override.json",
			"/etc/passwd",
			"..",
			".",
			"a\\b.json",
			`1700000000000-${"a".repeat(64)}.json\0`,
			`1700000000000-${"A".repeat(64)}.json`,
			`1700000000000-${"a".repeat(63)}.json`,
			`${"1".repeat(200)}.json`,
		];
		for (const badId of badIds) {
			expect(() => layer.snapshot(badId)).toThrow(/Unknown history snapshot/u);
		}
	});

	it("rejects symlinked parent/target dirs on write and malformed seals", () => {
		const root = makeDir();
		const outsideDir = makeDir("drone-outside-");
		symlinkSync(outsideDir, join(root, "drone"), DIR_SYMLINK_TYPE);
		const { layer } = makeDemoLayer(root);
		expect(() => layer.write({ version: 1, label: "x" }, "x")).toThrow(/symlink rejected/u);
		expect(layer.load().status).toBe("tampered");

		const root2 = makeDir();
		const d2 = makeDemoLayer(root2);
		mkdirSync(d2.dir, { recursive: true });
		const outsideFile = join(outsideDir, "target.json");
		writeFileSync(outsideFile, "{}");
		if (trySymlinkFile(outsideFile, d2.file)) {
			expect(() => d2.layer.write({ version: 1, label: "x" }, "x")).toThrow(/symlink rejected/u);
		}

		const root3 = makeDir();
		const d3 = makeDemoLayer(root3);
		d3.layer.write({ version: 1, label: "ok" }, "ok");
		const origSeal = JSON.parse(readFileSync(d3.sealFile, "utf8")) as { sha256: string };
		writeFileSync(d3.sealFile, JSON.stringify({ sha256: origSeal.sha256.toUpperCase() }));
		expect(d3.layer.load().status).toBe("tampered");
		writeFileSync(d3.sealFile, "null");
		expect(d3.layer.load().status).toBe("tampered");
		writeFileSync(d3.sealFile, JSON.stringify({ sha256: origSeal.sha256.slice(0, 32) }));
		expect(d3.layer.load().status).toBe("tampered");
	});

	it("clears provenance/diffs and bypasses applyCustomEvapFromSnapshot in safe mode", () => {
		const agentDir = makeDir("drone-safemode-evap-");
		configStore(agentDir).save("global", { evaporation: { snipThreshold: 45 } });
		vi.stubEnv(DRONE_SAFE_MODE_ENV, "1");
		const fakePi = {};
		const snap = refreshTurnHarnessOverride(fakePi, agentDir);
		expect(snap.provenance).toEqual({});
		expect(snap.diffs).toEqual([]);
		expect(readEvapConfig(agentDir, undefined, snap).tiers.snip).not.toBe(45);
	});
});
