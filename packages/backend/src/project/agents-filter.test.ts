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

describe("filterProjectAgentsFiles ancestor symlink hardening", () => {
	it("blocks symlinks escaping cwd to ancestor dotfiles, ancestor dirs, or relative paths", () => {
		const root = mkdtempSync(join(tmpdir(), "drone-agents-ancestor-escape-"));
		dirs.push(root);
		const ancestorSecret = join(root, ".npmrc");
		const ancestorAgents = join(root, "AGENTS.md");
		const ancestorDotLink = join(root, "CLAUDE.md");
		const projectDir = join(root, "projects", "study-c");
		const agentDir = join(root, "agent");
		const projectAgentsLink = join(projectDir, "AGENTS.md");
		const linkedAncestorDir = join(projectDir, "linked-root");

		mkdirSync(projectDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(ancestorSecret, "//registry.npmjs.org/:_authToken=secret\n");
		writeFileSync(ancestorAgents, "# Real ancestor\n");
		symlinkSync(ancestorSecret, projectAgentsLink);
		symlinkSync(ancestorSecret, ancestorDotLink);
		symlinkSync(root, linkedAncestorDir, "junction");

		const filtered = filterProjectAgentsFiles(
			[
				{ path: ancestorAgents, content: "# Real ancestor" },
				{ path: projectAgentsLink, content: "leaked secret" },
				{ path: ancestorDotLink, content: "leaked dotfile" },
				{ path: join(linkedAncestorDir, "AGENTS.md"), content: "via linked dir" },
				{ path: "AGENTS.md", content: "relative" },
			],
			projectDir,
			agentDir,
			true,
		);
		expect(filtered.map((f) => f.path)).toEqual([ancestorAgents]);
	});
});

describe("filterProjectAgentsFiles context-file name allowlist (L1/L2)", () => {
	it("rejects context names that resolve to non-context files and non-context names anywhere", () => {
		const root = mkdtempSync(join(tmpdir(), "drone-agents-names-"));
		dirs.push(root);
		const projectDir = join(root, "project");
		const agentDir = join(root, "agent");
		const home = join(root, "home");
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(home, { recursive: true });
		writeFileSync(join(projectDir, ".env"), "SECRET=1\n");
		writeFileSync(join(home, ".npmrc"), "//registry.npmjs.org/:_authToken=secret\n");
		writeFileSync(join(root, ".npmrc"), "token\n");
		writeFileSync(join(agentDir, "notes.txt"), "not context\n");
		writeFileSync(join(projectDir, "claude.md"), "# Lowercase is fine\n");
		symlinkSync(join(projectDir, ".env"), join(projectDir, "AGENTS.md"));
		symlinkSync(join(home, ".npmrc"), join(projectDir, "AGENTS.override.md"));
		symlinkSync(join(home, ".npmrc"), join(agentDir, "AGENTS.md"));

		const paths = [
			join(projectDir, "AGENTS.md"),
			join(projectDir, "AGENTS.override.md"),
			join(agentDir, "AGENTS.md"),
			join(root, ".npmrc"),
			join(agentDir, "notes.txt"),
			join(projectDir, "claude.md"),
		];
		const filtered = filterProjectAgentsFiles(
			paths.map((path) => ({ path, content: "x" })),
			projectDir,
			agentDir,
			true,
		);
		expect(filtered.map((f) => f.path)).toEqual([join(projectDir, "claude.md")]);
	});
});
