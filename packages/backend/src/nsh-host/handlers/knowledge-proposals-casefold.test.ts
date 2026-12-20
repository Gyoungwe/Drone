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
	// Without an injected probe the real one runs; paths it cannot probe are treated as case-insensitive.
	const unprobed = { ...linux, home: "/no-such-drone-home" };
	expect(isProtectedPath("/NO-SUCH-DRONE-HOME", unprobed)).toBe(true);
});
