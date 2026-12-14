import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { filterProjectAgentsFiles } from "./trust-loader";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("filterProjectAgentsFiles", () => {
	it("excludes ancestor repository AGENTS.md while keeping project-local and agentDir AGENTS.md", () => {
		const root = mkdtempSync(join(tmpdir(), "drone-agents-filter-"));
		dirs.push(root);
		const parentAgents = join(root, "AGENTS.md");
		const projectDir = join(root, "projects", "study-a");
		const projectAgents = join(projectDir, "AGENTS.md");
		const agentDir = join(root, "agent");
		const userAgents = join(agentDir, "AGENTS.md");

		mkdirSync(projectDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(parentAgents, "# Parent monorepo engineering rules\n");
		writeFileSync(projectAgents, "# Study A research protocol\n");
		writeFileSync(userAgents, "# User global preferences\n");

		const filtered = filterProjectAgentsFiles(
			[
				{ path: parentAgents, content: "# Parent" },
				{ path: projectAgents, content: "# Study A" },
				{ path: userAgents, content: "# User" },
			],
			projectDir,
			agentDir,
		);

		expect(filtered.map((f) => f.path)).toEqual([projectAgents, userAgents]);
	});

	it("blocks symlinked AGENTS.md escaping project root via realpathSync", () => {
		const root = mkdtempSync(join(tmpdir(), "drone-agents-symlink-"));
		dirs.push(root);
		const parentAgents = join(root, "AGENTS.md");
		const projectDir = join(root, "projects", "study-b");
		const agentDir = join(root, "agent");
		const symlinkAgents = join(projectDir, "AGENTS.md");

		mkdirSync(projectDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(parentAgents, "# Escaped ancestor rules\n");
		symlinkSync(parentAgents, symlinkAgents);

		const filtered = filterProjectAgentsFiles(
			[{ path: symlinkAgents, content: "# Escaped" }],
			projectDir,
			agentDir,
		);
		expect(filtered).toEqual([]);
	});
});
