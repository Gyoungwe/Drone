import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DirectJobs } from "./direct-job";
import type { DirectReply } from "./direct-remote";

it("emits a single terminal transition when logs and status finish concurrently", async () => {
	const root = await mkdtemp(join(tmpdir(), "direct-state-"));
	const publish = vi.fn();
	const remote = vi.fn(
		async (): Promise<DirectReply> => ({ state: "succeeded", exitCode: 0, text: "token=private-fixture" }),
	);
	remote.mockResolvedValueOnce({ state: "running" });
	const jobs = new DirectJobs(root, publish, remote);
	try {
		const draft = jobs.prepare(
			{ host: "host.invalid", alias: "host" },
			{ root: "/work", cwd: "/work", command: "true", resources: "", result: "" },
		);
		const job = await jobs.approve(draft.id);
		const [, log] = await Promise.all([jobs.action(job.id, "status"), jobs.action(job.id, "log")]);
		expect(log.text).not.toContain("private-fixture");
		expect(publish).toHaveBeenCalledTimes(2);
		expect(await jobs.list()).toMatchObject([{ state: "succeeded", exitCode: 0 }]);
	} finally {
		jobs.close();
		await rm(root, { recursive: true, force: true });
	}
});

it("binds a single approval, restores running jobs and cancels only their own group", async () => {
	const root = await mkdtemp(join(tmpdir(), "direct-"));
	const remote = vi.fn(async () => ({ state: "running" as const }));
	const host = { alias: "test", host: "lab.invalid" };
	const jobs = new DirectJobs(root, vi.fn(), remote);
	try {
		const input = {
			command: "true",
			root: "/tmp/work",
			cwd: "/tmp/work",
			resources: "1 CPU",
			result: "out.txt",
		};
		expect(() => jobs.prepare(host, { ...input, cwd: "/tmp/work2" })).toThrow();
		expect(() => jobs.prepare(host, { ...input, result: "../x" })).toThrow();
		const draft = jobs.prepare(host, input);
		await expect(jobs.approve("wrong")).rejects.toThrow();
		expect(remote).not.toHaveBeenCalled();
		const job = await jobs.approve(draft.id);
		await expect(jobs.approve(draft.id)).rejects.toThrow();
		const restarted = new DirectJobs(root, vi.fn(), remote);
		expect(await restarted.list()).toMatchObject([{ id: job.id, state: "running" }]);
		await expect(restarted.action("direct-other", "cancel")).rejects.toThrow();
		await restarted.action(job.id, "cancel");
		restarted.close();
		expect(remote).toHaveBeenLastCalledWith(host, "cancel", expect.objectContaining({ id: job.id }), root);
	} finally {
		jobs.close();
		await rm(root, { recursive: true, force: true });
	}
});
