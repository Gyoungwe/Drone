import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { isProtectedPath } from "./knowledge-proposals";

it("keeps case on case-sensitive volumes and folds only where the volume does (#548)", () => {
	const linux = {
		platform: "linux",
		home: "/home/alice",
		daily: "/home/alice/.drone/daily",
		tmp: "/tmp",
	} as const;
	const sensitive = { ...linux, foldsCase: () => false };
	for (const p of ["/HOME/alice", "/HOME", "/Tmp", "/USR", "/Home/alice/.drone/daily"])
		expect(isProtectedPath(p, sensitive)).toBe(false);
	for (const p of ["/home/alice", "/home", "/tmp", "/usr", "/home/alice/.drone/daily"])
		expect(isProtectedPath(p, sensitive)).toBe(true);
	const insensitive = { ...linux, foldsCase: () => true };
	for (const p of ["/HOME/alice", "/HOME", "/Tmp", "/USR"])
		expect(isProtectedPath(p, insensitive)).toBe(true);
});

it("uses the real filesystem probe when none is injected", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "kp-casefold-")));
	try {
		mkdirSync(join(root, "home"));
		const env = {
			platform: process.platform,
			home: join(root, "home"),
			daily: join(root, "d"),
			tmp: join(root, "t"),
		};
		// `HOME` does not exist on a case-sensitive volume; the probe then judges `root` through its entry `home`.
		expect(isProtectedPath(join(root, "HOME"), env)).toBe(existsSync(join(root, "HOME")));
		expect(isProtectedPath(join(root, "home"), env)).toBe(true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
