import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { childGateRoots } from "../src/bots/dispatch";
import { makePermissionGateExtensions } from "../src/permissions/extension";
import { gateHost } from "./fixtures/review-gate";

// T664 acceptance 19: the analysis bot writes into its own results folder without being asked;
// every other write, and every bash command, follows the existing rules.

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

// The fixture project lives in the system temp folder, whose own allowance is turned off here so the
// project rules apply as they would in a real project folder.
const STRICT = { autoApproveProjectEdits: false, outside: { temporary: "ask" } };

async function setup(config: Record<string, unknown> = STRICT) {
	const host = await gateHost();
	cleanups.push(host.cleanup);
	await mkdir(join(host.agentDir, "drone"), { recursive: true });
	await writeFile(join(host.agentDir, "drone", "permissions.json"), JSON.stringify(config));
	const analysis = await host.work(host.find("analysis"));
	const other = await host.work(host.find("analysis"));
	const resultDir = (await analysis.record())?.resultDir ?? "";
	const otherDir = (await other.record())?.resultDir ?? "";
	const confirm = vi.fn(async () => false);
	const hooks: Record<string, (...args: unknown[]) => unknown> = {};
	const pi = {
		on: (name: string, fn: (...args: unknown[]) => unknown) => {
			hooks[name] = fn;
		},
	};
	const roots = childGateRoots(host.bots);
	await makePermissionGateExtensions(host.agentDir, {
		projectRoot: host.cwd,
		confirm,
		...roots,
	}).gate.factory(pi as never);
	const call = (toolName: string, input: Record<string, unknown>, sessionId = analysis.sessionId) =>
		hooks.tool_call?.(
			{ type: "tool_call", toolName, toolCallId: `${toolName}-${Math.random()}`, input },
			{ cwd: host.cwd, sessionManager: { getSessionId: () => sessionId } },
		);
	return { ...host, analysis, other, resultDir, otherDir, confirm, call };
}

it("does not ask for write or edit inside this work's results folder", async () => {
	const { resultDir, call, confirm } = await setup();
	expect(await call("write", { path: join(resultDir, "de.tsv"), content: "x" })).toBeUndefined();
	expect(await call("edit", { path: join(resultDir, "sub", "notes.md"), edits: [] })).toBeUndefined();
	expect(confirm).not.toHaveBeenCalled();
});

it("asks as before for writes outside it, through links or .., into another work's folder, and for bash", async () => {
	const { cwd, resultDir, otherDir, call, confirm } = await setup();
	await mkdir(join(cwd, "elsewhere"));
	await symlink(join(cwd, "elsewhere"), join(resultDir, "escape"));
	const outside = [
		join(cwd, "notes.md"),
		join(resultDir, "escape", "x.tsv"),
		join(resultDir, "..", "x.tsv"),
		join(otherDir, "x.tsv"),
	];
	for (const path of outside)
		expect(await call("write", { path, content: "x" }), path).toMatchObject({ block: true });
	// bash keeps the existing rules: a command that is asked elsewhere is asked inside the folder too.
	expect(await call("bash", { command: `rm ${join(resultDir, "x.tsv")}` })).toMatchObject({ block: true });
	expect(await call("bash", { command: `rm ${join(cwd, "x.tsv")}` })).toMatchObject({ block: true });
	expect(confirm).toHaveBeenCalledTimes(outside.length + 2);
});

it("gives another session nothing, and keeps deny rules", async () => {
	const { resultDir, call, confirm } = await setup({ ...STRICT, rules: { write: "deny" } });
	expect(await call("write", { path: join(resultDir, "de.tsv"), content: "x" })).toMatchObject({
		block: true,
	});
	expect(confirm).not.toHaveBeenCalled();
	const fresh = await setup();
	expect(
		await fresh.call("write", { path: join(fresh.resultDir, "x"), content: "x" }, "someone-else"),
	).toMatchObject({
		block: true,
	});
});

it("changes nothing but the in-folder write/edit ask, in every mode and with the default rules", async () => {
	for (const config of [STRICT, {}])
		for (const mode of ["default", "fullAccess"] as const) {
			const host = await setup(config);
			await mkdir(join(host.cwd, "elsewhere"));
			await symlink(join(host.cwd, "elsewhere"), join(host.resultDir, "escape"));
			// The same gate as base: only the bot definition folders, no results-folder root.
			const gate = async (roots: object) => {
				const hooks: Record<string, (...args: unknown[]) => unknown> = {};
				const confirm = vi.fn(async () => false);
				await makePermissionGateExtensions(host.agentDir, {
					projectRoot: host.cwd,
					confirm,
					getMode: () => mode,
					...roots,
				}).gate.factory({
					on: (name: string, fn: (...args: unknown[]) => unknown) => (hooks[name] = fn),
				} as never);
				return async (toolName: string, input: Record<string, unknown>) => ({
					result: await hooks.tool_call?.(
						{ type: "tool_call", toolName, toolCallId: `${toolName}-${Math.random()}`, input },
						{ cwd: host.cwd, sessionManager: { getSessionId: () => host.analysis.sessionId } },
					),
					asked: confirm.mock.calls.length,
				});
			};
			const base = await gate({});
			const now = await gate(childGateRoots(host.bots));
			const calls: Array<[string, Record<string, unknown>]> = [
				["write", { path: join(host.cwd, "notes.md"), content: "x" }],
				["write", { path: join(host.resultDir, "escape", "x.tsv"), content: "x" }],
				["write", { path: join(host.resultDir, "..", "x.tsv"), content: "x" }],
				["edit", { path: join(host.otherDir, "x.tsv"), edits: [] }],
				["bash", { command: `rm ${join(host.resultDir, "x.tsv")}` }],
				["bash", { command: `echo x > ${join(host.resultDir, "x.tsv")}` }],
			];
			for (const [tool, input] of calls)
				expect(await now(tool, input), `${mode} ${tool} ${JSON.stringify(input)}`).toEqual(
					await base(tool, input),
				);
			for (const tool of ["write", "edit"]) {
				const inside = await now(tool, {
					path: join(host.resultDir, `${tool}.tsv`),
					content: "x",
					edits: [],
				});
				expect(inside.result, `${mode} ${tool} inside`).toBeUndefined();
			}
		}
});
