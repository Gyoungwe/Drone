import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { makeHarnessExtension } from "../src/extensions/harness";
import { HarnessHost } from "../src/extensions/harness-host";
import { PiCoreLibraryLoader } from "../src/extensions/pi-core-library";
import { createMemoryHandlers } from "../src/nsh-host/handlers/memory";
import { createMemoryServicePort } from "../src/services/memory-port";

const staged = resolve(
	import.meta.dirname,
	"../../desktop/extension-packages/node_modules/@gyoungwe/pi-core",
);

it("projects pi-core entries through NSH, verifies both layers and closes accepted proposals", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-core-accept-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	try {
		const piCore = new PiCoreLibraryLoader(() => ({ key: "pi-core", root: staged }));
		const memory = createMemoryServicePort(piCore);
		const host = new HarnessHost({
			roots: () => [],
			agentDir: () => agentDir,
			keyProtector: () => undefined,
		});
		const handlers = new Map();
		const branch = [];
		const appendEntry = (customType, data) =>
			branch.push({ type: "custom", customType, data, timestamp: new Date().toISOString() });
		makeHarnessExtension(host.deps(), "main").factory({
			events: createEventBus(),
			on: (k, f) => handlers.set(k, f),
			appendEntry,
		});
		const ctx = {
			cwd,
			isProjectTrusted: () => true,
			sessionManager: { getSessionId: () => "test", getBranch: () => branch },
		};
		handlers.get("session_start")({}, ctx);
		const rpc = createMemoryHandlers({
			backend: { memory, decisionFeedback: host },
			agentDir,
			defaultCwd: cwd,
			workspaceRoots: [cwd],
		});
		for (const layer of ["project", "global"]) {
			const content = `  Read back ${layer}\r\nsecond line  \n`;
			appendEntry("pi-core.memory-proposal.v1", {
				v: 1,
				traceId: layer,
				suggestedTitle: "Format  Note",
				suggestedContent: content,
			});
			expect(await rpc["memory.listProposals"]()).toHaveLength(1);
			const saved = await rpc["memory.resolveProposal"](layer, `accept_${layer}`);
			expect(saved.title).toBe("Format Note");
			expect(saved.content).toBe(`Read back ${layer}\nsecond line`);
			expect(await rpc["memory.listProposals"]()).toEqual([]);
			const file = saved.id.split(":")[2];
			const dir = layer === "project" ? join(cwd, ".pi") : agentDir;
			expect(readFileSync(join(dir, "pi-core", "memory", file), "utf8")).toContain(content.trim());
			await rpc["memory.upsert"]({ ...saved, content: "Edited" });
			expect((await rpc["memory.list"](layer))[0].content).toBe("Edited");
			await rpc["memory.remove"](saved.id);
			expect(await rpc["memory.list"](layer)).toEqual([]);
		}
		handlers.get("session_shutdown")();
	} finally {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	}
});
