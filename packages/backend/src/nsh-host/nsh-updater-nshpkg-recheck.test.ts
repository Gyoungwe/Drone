import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	applyUiNshPackageUpdate,
	DRONE_APP_ID,
	hasEmbeddedNshPkgTrust,
	removeStagedUiNshPackage,
	resolveNshPkgNextPath,
} from "./nsh-updater-nshpkg";

const sha256 = (buf: Uint8Array | string) => createHash("sha256").update(buf).digest("hex");

it("rejects ancestor symlinks and forbidden dirs before creating or chmodding directories", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nshpkg-preflight-"));
	try {
		const pkgBuf = Buffer.from("PREFLIGHT_BYTES", "utf8");
		const expectedSha256 = sha256(pkgBuf);
		const appTarget = join(dir, "Drone.app", "Contents", DRONE_APP_ID, "updates", "next.nshpkg");
		expect(() =>
			applyUiNshPackageUpdate({ pkgBuffer: pkgBuf, expectedSha256, targetNextPath: appTarget }),
		).toThrow(/inside app bundle/);
		expect(existsSync(join(dir, "Drone.app"))).toBe(false);

		const safeNext = join(dir, "safe-home", DRONE_APP_ID, "updates", "next.nshpkg");
		expect(() =>
			applyUiNshPackageUpdate({
				pkgBuffer: pkgBuf,
				expectedSha256,
				targetNextPath: safeNext,
				forbiddenUiDir: join(dir, "missing-ui"),
			}),
		).toThrow();
		expect(existsSync(join(dir, "safe-home"))).toBe(false);

		if (process.platform !== "win32") {
			const outside = join(dir, "outside");
			const alias = join(dir, "alias");
			mkdirSync(join(outside, "home"), { recursive: true });
			symlinkSync(outside, alias);
			const aliasHome = join(alias, "home");
			expect(() =>
				applyUiNshPackageUpdate({
					pkgBuffer: pkgBuf,
					expectedSha256,
					baseDir: aliasHome,
					targetNextPath: join(
						aliasHome,
						"Library",
						"Application Support",
						DRONE_APP_ID,
						"updates",
						"next.nshpkg",
					),
				}),
			).toThrow(/symlink/);
			expect(existsSync(join(outside, "home", "Library"))).toBe(false);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rejects ancestor symlinks and trailing newlines in hasEmbeddedNshPkgTrust", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nshpkg-trust-recheck-"));
	try {
		const outsideUi = join(dir, "outside-ui");
		mkdirSync(join(outsideUi, "assets"), { recursive: true });
		writeFileSync(
			join(outsideUi, "assets", "nsh-updater.json"),
			JSON.stringify({ id: DRONE_APP_ID, packages: { roots: ["rootPub"] } }),
		);
		expect(hasEmbeddedNshPkgTrust({ DRONE_NSH_UI_DIR: outsideUi }, process.platform)).toBe(true);
		expect(hasEmbeddedNshPkgTrust({ DRONE_NSH_UI_DIR: `${outsideUi}\n` }, process.platform)).toBe(false);
		if (process.platform !== "win32") {
			const aliasUi = join(dir, "alias-ui");
			symlinkSync(outsideUi, aliasUi);
			expect(hasEmbeddedNshPkgTrust({ DRONE_NSH_UI_DIR: aliasUi }, process.platform)).toBe(false);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("removes staged next.nshpkg only when exact (dev, ino) identity and SHA-256 match", () => {
	const dir = mkdtempSync(join(tmpdir(), "drone-nshpkg-rollback-id-"));
	try {
		const pkgBuf = Buffer.from("IDENTICAL_NSHPKG_BYTES", "utf8");
		const expectedSha256 = sha256(pkgBuf);
		const targetNext = join(dir, "rb-home", DRONE_APP_ID, "updates", "next.nshpkg");
		const applied = applyUiNshPackageUpdate({
			pkgBuffer: pkgBuf,
			expectedSha256,
			targetNextPath: targetNext,
		});

		// Replace file with identical bytes (different inode) -> must NOT be deleted
		rmSync(applied.targetPath);
		writeFileSync(applied.targetPath, pkgBuf);
		removeStagedUiNshPackage(applied.targetPath, applied.sha256, applied.stagedIdentity);
		expect(existsSync(applied.targetPath)).toBe(true);

		// Matching identity & SHA-256 -> removed cleanly
		const applied2 = applyUiNshPackageUpdate({
			pkgBuffer: pkgBuf,
			expectedSha256,
			targetNextPath: targetNext,
		});
		removeStagedUiNshPackage(applied2.targetPath, applied2.sha256, applied2.stagedIdentity);
		expect(existsSync(applied2.targetPath)).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rejects trailing newline in HOME and ignores symlink replacement during rollback", () => {
	expect(resolveNshPkgNextPath({ HOME: "/Users/alice\n" }, "darwin")).toBeNull();
	expect(resolveNshPkgNextPath({ HOME: " /Users/alice" }, "darwin")).toBeNull();
	expect(resolveNshPkgNextPath({ APPDATA: "C:\\Users\\alice\\AppData\\Roaming\r\n" }, "win32")).toBeNull();
	if (process.platform === "win32") return;
	const dir = mkdtempSync(join(tmpdir(), "drone-nshpkg-rb-sym-"));
	try {
		const pkgBuf = Buffer.from("SYMLINK_RB_BYTES", "utf8");
		const expectedSha256 = sha256(pkgBuf);
		const targetNext = join(dir, DRONE_APP_ID, "updates", "next.nshpkg");
		const applied = applyUiNshPackageUpdate({
			pkgBuffer: pkgBuf,
			expectedSha256,
			targetNextPath: targetNext,
		});
		const decoy = join(dir, "decoy.nshpkg");
		writeFileSync(decoy, pkgBuf);
		rmSync(applied.targetPath);
		symlinkSync(decoy, applied.targetPath);
		removeStagedUiNshPackage(applied.targetPath, applied.sha256, applied.stagedIdentity);
		expect(existsSync(decoy)).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rejects POSIX ancestor symlink containing backslash before mkdir or chmod", () => {
	if (process.platform === "win32") return;
	const dir = mkdtempSync(join(tmpdir(), "drone-nshpkg-bs-symlink-"));
	try {
		const outside = join(dir, "outside");
		const existingUpdates = join(outside, "home", DRONE_APP_ID, "updates");
		mkdirSync(existingUpdates, { recursive: true });
		chmodSync(existingUpdates, 0o755);
		const aliasBackslash = join(dir, "user\\name");
		symlinkSync(outside, aliasBackslash);

		const pkgBuf = Buffer.from("BACKSLASH_SYMLINK_BYTES", "utf8");
		const expectedSha256 = sha256(pkgBuf);
		const aliasBase = join(aliasBackslash, "home");

		expect(() =>
			applyUiNshPackageUpdate(
				{
					pkgBuffer: pkgBuf,
					expectedSha256,
					baseDir: aliasBase,
					targetNextPath: join(aliasBase, DRONE_APP_ID, "updates", "next.nshpkg"),
				},
				"linux",
			),
		).toThrow(/symlink/);
		expect(lstatSync(existingUpdates).mode & 0o777).toBe(0o755);

		const missingBase = join(aliasBackslash, "new-home");
		expect(() =>
			applyUiNshPackageUpdate(
				{
					pkgBuffer: pkgBuf,
					expectedSha256,
					baseDir: missingBase,
					targetNextPath: join(missingBase, DRONE_APP_ID, "updates", "next.nshpkg"),
				},
				"linux",
			),
		).toThrow(/symlink/);
		expect(existsSync(join(outside, "new-home"))).toBe(false);

		const outsideUi = join(outside, "ui");
		mkdirSync(join(outsideUi, "assets"), { recursive: true });
		writeFileSync(
			join(outsideUi, "assets", "nsh-updater.json"),
			JSON.stringify({ id: DRONE_APP_ID, packages: { roots: ["rootPub"] } }),
		);
		expect(hasEmbeddedNshPkgTrust({ DRONE_NSH_UI_DIR: join(aliasBackslash, "ui") }, "linux")).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
