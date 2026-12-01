import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type PluginFileCall, PluginFileCapabilities } from "./file-capabilities";

// T685: a project under macOS /tmp is granted as /tmp/… by the panel while sessions see /private/tmp/…
// (or the reverse). roots.resolve compares canonical paths on both sides, without widening any grant.

const sessionCall = (workspaceDirectory: string): PluginFileCall => ({
	scope: { kind: "session", workspaceId: "w", workspaceDirectory, sessionId: "s" },
	signal: new AbortController().signal,
	bootstrap: false,
});
/** Per-test temp directory and caller (reassigned in beforeEach). */
const fixture = { base: "", call: sessionCall("") };

beforeEach(async () => {
	fixture.base = await realpath(await mkdtemp(join(tmpdir(), "drone-root-alias-")));
	fixture.call = sessionCall(fixture.base);
});

afterEach(async () => {
	await rm(fixture.base, { recursive: true, force: true });
});

/** `real/` plus `alias -> real` (the same shape as /tmp -> /private/tmp), and a directory outside the grant. */
async function layout() {
	const real = join(fixture.base, "real");
	const alias = join(fixture.base, "alias");
	const outside = join(fixture.base, "outside");
	await mkdir(join(real, "papers"), { recursive: true });
	await mkdir(outside);
	await symlink(real, alias, "dir");
	const cache = join(fixture.base, "cache");
	await mkdir(cache);
	return { real, alias, outside, cache };
}

const grant = (path: string) => ({
	handle: "granted",
	path,
	kind: "files" as const,
	scope: { kind: "application" as const },
});

describe("roots.resolve across path aliases", () => {
	it.each(["alias", "real"] as const)(
		"granted through the %s spelling, both spellings find it",
		async (granted) => {
			const dirs = await layout();
			const ports = await PluginFileCapabilities.create([grant(dirs[granted])], dirs.cache);
			for (const path of [dirs.real, dirs.alias, `${dirs.alias}/`])
				expect(await ports.resolveRoot({ path, kind: "files" }, fixture.call)).toEqual({ handle: "granted" });
		},
	);

	it("matches the real macOS /tmp alias when the platform has one", async () => {
		const tmp = await realpath("/tmp").catch(() => "/tmp");
		const dir = await mkdtemp(join("/tmp", "drone-root-alias-"));
		try {
			const ports = await PluginFileCapabilities.create([grant(dir)], await realpath(dir));
			const canonical = join(tmp, dir.slice("/tmp".length));
			for (const path of [dir, canonical])
				expect(await ports.resolveRoot({ path, kind: "files" }, fixture.call)).toEqual({ handle: "granted" });
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("does not widen the grant: subdirectories, other kinds, links to outside and missing paths stay refused", async () => {
		const dirs = await layout();
		const outward = join(dirs.real, "escape");
		await symlink(dirs.outside, outward, "dir");
		const ports = await PluginFileCapabilities.create([grant(dirs.alias)], dirs.cache);
		for (const path of [join(dirs.alias, "papers"), outward, dirs.outside, join(fixture.base, "missing")])
			await expect(ports.resolveRoot({ path, kind: "files" }, fixture.call)).rejects.toThrow(
				"Plugin root path was not granted",
			);
		await expect(ports.resolveRoot({ path: dirs.real, kind: "state" }, fixture.call)).rejects.toThrow(
			"Plugin root path was not granted",
		);
	});
});
