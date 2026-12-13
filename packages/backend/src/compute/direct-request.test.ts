import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { PermissionGate } from "../permissions/gate";
import { DirectJobs } from "./direct-job";
import { runRemote } from "./direct-remote";
import { answerDirectJob } from "./direct-request";

vi.mock("./direct-remote", () => ({ runRemote: vi.fn(async () => ({ direct: true })) }));

it("shows the exact command for an explicit one-time decision, and never starts after denial", async () => {
	const root = await mkdtemp(join(tmpdir(), "direct-denied-"));
	const jobs = new DirectJobs(root, vi.fn());
	const gate = new PermissionGate(() => undefined);
	const confirm = vi.spyOn(gate, "confirm").mockResolvedValue(false);
	const host = { host: "host.invalid", alias: "lab" };
	const command = "printf 'test'";
	try {
		const result = await new Promise((resolve) =>
			answerDirectJob(
				gate,
				{
					host: "lab",
					root: "/work",
					cwd: "/work/test",
					command,
					result: "",
					resources: "",
					action: "submit",
					reply: resolve,
				},
				{ getHost: async () => host },
				jobs,
			),
		);
		expect(result).toEqual({ ok: false });
		expect(confirm).toHaveBeenCalledWith(
			expect.any(String),
			expect.stringContaining(command),
			{ kind: "command", explicit: true },
			undefined,
		);
		expect(runRemote).toHaveBeenCalledExactlyOnceWith(host, "probe", {}, root);
		expect(await jobs.list()).toEqual([]);
	} finally {
		jobs.close();
		await rm(root, { recursive: true, force: true });
	}
});
