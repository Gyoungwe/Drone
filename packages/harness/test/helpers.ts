import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { type CapabilityEntry, skillEntries } from "../src/router/entries.ts";

/** Temporary agentDirs, removed after each test of the importing file. */
const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
export async function tempDir(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "drone-harness-models-"));
	roots.push(root);
	return root;
}

export const SECRET = "sk-live1234567890abcdefXYZ";
export const BODY_MARKER = "BODY-ONLY-MARKER-91f2";

/** A skill whose body holds a marker and whose description holds a secret: neither may leave. */
export async function skillWithBody(dir: string): Promise<CapabilityEntry> {
	const file = join(dir, "skills", "plot-helper", "SKILL.md");
	await mkdir(join(dir, "skills", "plot-helper"), { recursive: true });
	await writeFile(
		file,
		`---\nname: plot-helper\ndescription: Make figures. token=${SECRET}\n---\n\n${BODY_MARKER}\n`,
	);
	const [entry] = skillEntries([
		{
			name: "plot-helper",
			description: `Make figures. token=${SECRET}`,
			filePath: file,
			baseDir: join(dir, "skills", "plot-helper"),
			sourceInfo: { path: file, source: "local", scope: "user", origin: "top-level" },
			disableModelInvocation: false,
		},
	]);
	if (!entry) throw new Error("no entry");
	return entry;
}
