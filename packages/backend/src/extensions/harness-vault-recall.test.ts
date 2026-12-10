import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RecallCandidatesRequest } from "@gyoungwe/drone-harness";
import { expect, it, vi } from "vitest";
import { collectProjectVaultCandidates } from "./harness-vault-recall";

function request(
	query: string,
	add: (items: readonly unknown[]) => void,
	projectTags: readonly string[] = [],
): RecallCandidatesRequest {
	return {
		v: 1,
		query,
		memoryQuery: query,
		projectTrusted: true,
		projectTags,
		needVault: true,
		needSessionRecall: false,
		needTemporal: false,
		limit: 12,
		add: add as RecallCandidatesRequest["add"],
	};
}

async function withTempDirectory(prefix: string, action: (base: string) => Promise<void>): Promise<void> {
	const base = mkdtempSync(join(tmpdir(), prefix));
	try {
		await action(base);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
}

function projectSearchQuery(base: string, project: string, alias: string) {
	return vi.fn(async (action: string, _input: unknown, cwd?: string) => {
		if (action === "binding") return { bound: true, revision: 4 };
		const root = cwd === realpathSync(project) ? realpathSync(project) : realpathSync(alias);
		return {
			hits: [
				{
					id: root === realpathSync(project) ? "owned" : "alias-owned",
					title: "本项目记录",
					path: join(root, "analysis.md"),
					scope: "project",
				},
				{ id: "tagged", title: "项目标签记录", path: "relative/notes.md", projectTag: "project:project-a" },
				{
					id: "wrong-scope",
					title: "其他项目 canary",
					path: join(base, "project-z", "canary.md"),
					scope: "project",
				},
				{ id: "foreign-release", title: "v0.1.17 发布说明", path: join(base, "RELEASE-NOTES.md") },
			],
		};
	});
}

async function checkProjectAliasIsolation(base: string): Promise<void> {
	const project = join(base, "project-a");
	const alias = join(base, "topic-b");
	mkdirSync(project);
	mkdirSync(alias);
	const query = projectSearchQuery(base, project, alias);
	const add = vi.fn();
	const setHasVault = vi.fn();
	await collectProjectVaultCandidates(
		{ query } as never,
		realpathSync(project),
		{ ...request("肺肠轴靶标", add, ["project:project-a"]), setHasVault },
		{ projectTrusted: true, projectAliases: async () => [realpathSync(alias)] },
		() => false,
	);
	expect(query).toHaveBeenCalledWith(
		"search",
		expect.objectContaining({
			scopeMode: "project-only",
			projectPaths: [realpathSync(project), realpathSync(alias)],
		}),
		realpathSync(project),
	);
	expect(add).toHaveBeenCalledWith(
		expect.arrayContaining([
			expect.objectContaining({ id: "owned", projectScoped: true }),
			expect.objectContaining({ id: "alias-owned", projectScoped: true }),
			expect.objectContaining({ id: "tagged", projectScoped: true }),
		]),
	);
	expect(JSON.stringify(add.mock.calls)).not.toContain("foreign-release");
	expect(JSON.stringify(add.mock.calls)).not.toContain("wrong-scope");
	expect(setHasVault).toHaveBeenCalledWith(true);
}

async function checkExplicitSharedFallback(base: string): Promise<void> {
	const project = join(base, "project-a");
	mkdirSync(project);
	const query = vi.fn(async (action: string, _input?: unknown) => {
		if (action === "binding") return { bound: true, revision: 8 };
		if (query.mock.calls.filter(([name]) => name === "search").length === 1) return { hits: [] };
		return {
			hits: [
				{ id: "shared", title: "通用统计知识", path: "shared/stats.md", scope: "shared" },
				{ id: "leak", title: "未标记文档", path: "LOCAL-VALIDATION.md" },
			],
		};
	});
	const add = vi.fn();
	await collectProjectVaultCandidates(
		{ query } as never,
		realpathSync(project),
		request("跨项目通用知识：统计方法", add),
		{ projectTrusted: true },
		() => false,
	);
	expect(
		query.mock.calls.some(
			([action, input]) => action === "search" && (input as { scopeMode?: string }).scopeMode === "shared",
		),
	).toBe(true);
	expect(add).toHaveBeenCalledWith([expect.objectContaining({ id: "shared" })]);
	expect(JSON.stringify(add.mock.calls)).not.toContain('"id":"leak"');
}

it("filters cross-project files and searches the current project plus explicit aliases", () =>
	withTempDirectory("drone-vault-recall-", checkProjectAliasIsolation));

it("uses shared fallback only for explicit requests and filters unscoped results", () =>
	withTempDirectory("drone-vault-shared-", checkExplicitSharedFallback));
