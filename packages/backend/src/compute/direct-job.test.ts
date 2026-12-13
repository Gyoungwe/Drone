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

it("isolates one-time approval drafts per scope and rejects traversal or multiline paths", async () => {
	const root = await mkdtemp(join(tmpdir(), "direct-scope-"));
	const remote = vi.fn(async () => ({ state: "running" as const }));
	const host = { alias: "test", host: "lab.invalid" };
	const jobs = new DirectJobs(root, vi.fn(), remote);
	try {
		const base = {
			command: "true",
			root: "/tmp/work",
			cwd: "/tmp/work",
			resources: "1 CPU",
			result: "out.txt",
		};
		expect(() => jobs.prepare(host, { ...base, root: "/tmp/work/sub/.." }, "session:a")).toThrow();
		expect(() => jobs.prepare(host, { ...base, cwd: "/tmp/work/sub/.." }, "session:a")).toThrow();
		expect(() => jobs.prepare(host, { ...base, result: "sub/../out.txt" }, "session:a")).toThrow();
		expect(() => jobs.prepare(host, { ...base, resources: "1 CPU\nspoofed" }, "session:a")).toThrow();
		const draft = jobs.prepare(host, base, "session:a");
		// Another session or UI scope cannot consume or discard session:a's one-time draft.
		await expect(jobs.approve(draft.id, "session:b")).rejects.toThrow(/scope/u);
		await expect(jobs.approve(draft.id, "ops-ui")).rejects.toThrow(/scope/u);
		jobs.discard(draft.id, "session:b");
		expect(remote).not.toHaveBeenCalled();
		// Original owner can still consume it exactly once.
		await jobs.approve(draft.id, "session:a");
		await expect(jobs.approve(draft.id, "session:a")).rejects.toThrow(/expired/u);
	} finally {
		jobs.close();
		await rm(root, { recursive: true, force: true });
	}
});

it("redacts secrets in both log and result previews and bounds result preview to 32 KiB tail", async () => {
	const root = await mkdtemp(join(tmpdir(), "direct-redact-"));
	const host = { alias: "test", host: "lab.invalid" };
	const secretPayload = [
		"A".repeat(40_000),
		"TAIL_MARKER",
		"AWS_SECRET_ACCESS_KEY=secret-aws-fixture",
		"SSH_PRIVATE_KEY=secret-ssh-fixture",
		"Authorization: Bearer bearer-secret-fixture",
		"sk-1234567890abcdef1234567890",
		"-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE=\n-----END OPENSSH PRIVATE KEY-----",
	].join("\n");
	const remote = vi.fn(async (_h: unknown, op: string): Promise<DirectReply> => {
		if (op === "start") return { state: "running" };
		return { state: "succeeded", exitCode: 0, text: secretPayload };
	});
	const jobs = new DirectJobs(root, vi.fn(), remote);
	try {
		const draft = jobs.prepare(host, {
			command: "true",
			root: "/tmp/work",
			cwd: "/tmp/work",
			resources: "",
			result: "out.txt",
		});
		const job = await jobs.approve(draft.id);
		const result = await jobs.action(job.id, "result");
		expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(32_768);
		expect(result.text).toContain("TAIL_MARKER");
		expect(result.text).not.toContain("secret-aws-fixture");
		expect(result.text).not.toContain("secret-ssh-fixture");
		expect(result.text).not.toContain("bearer-secret-fixture");
		expect(result.text).not.toContain("sk-1234567890abcdef1234567890");
		expect(result.text).not.toContain("b3BlbnNzaC1rZXktdjE=");
		const log = await jobs.action(job.id, "log");
		expect(log.text).not.toContain("secret-aws-fixture");
		expect(log.text).not.toContain("b3BlbnNzaC1rZXktdjE=");
	} finally {
		jobs.close();
		await rm(root, { recursive: true, force: true });
	}
});
