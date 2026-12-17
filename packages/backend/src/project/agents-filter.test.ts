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
	it("keeps ancestor, project-local and agentDir AGENTS.md for a trusted project; only agentDir when untrusted", () => {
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

		expect(filtered.map((f) => f.path)).toEqual([parentAgents, projectAgents, userAgents]);
		const untrusted = filterProjectAgentsFiles(
			[
				{ path: parentAgents, content: "# Parent" },
				{ path: projectAgents, content: "# Study A" },
				{ path: userAgents, content: "# User" },
			],
			projectDir,
			agentDir,
			false,
		);
		expect(untrusted.map((f) => f.path)).toEqual([userAgents]);
	});

	it("blocks symlinked/junctioned AGENTS.md escaping project root and rejects empty/relative escapes", () => {
		const root = mkdtempSync(join(tmpdir(), "drone-agents-symlink-"));
		dirs.push(root);
		const outsideDir = join(root, "outside-ancestor");
		const parentAgents = join(outsideDir, "AGENTS.md");
		const projectDir = join(root, "projects", "study-b");
		const agentDir = join(root, "agent");
		const linkSubdir = join(projectDir, "linked-ancestor");

		mkdirSync(outsideDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(parentAgents, "# Escaped ancestor rules\n");
		// Use directory junction so Windows CI runs without SeCreateSymbolicLinkPrivilege (no EPERM)
		symlinkSync(outsideDir, linkSubdir, "junction");

		const escapedAgents = join(linkSubdir, "AGENTS.md");
		const filtered = filterProjectAgentsFiles(
			[
				{ path: escapedAgents, content: "# Escaped" },
				{ path: join(projectDir, "..", "..", "outside-ancestor", "AGENTS.md"), content: "# Dotdot" },
				{ path: "", content: "# Empty" },
				{ path: "   ", content: "# Whitespace" },
			],
			projectDir,
			agentDir,
		);
		expect(filtered).toEqual([]);
	});
});
