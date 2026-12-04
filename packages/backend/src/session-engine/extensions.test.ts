import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PermissionGate } from "../permissions/gate";
import { createDroneRuntime } from "../runtime";
import { SessionTraces } from "../session/traces";
import { buildSessionCustomTools, createHostEventBus, type SessionExtensionDependencies } from "./extensions";
import { DefaultResourceLoader, SettingsManager } from "./sdk";

function dependencies(): SessionExtensionDependencies {
	return {
		runtime: createDroneRuntime(),
		subagentPreferBuiltin: false,
		getModelRuntime: async () => {
			throw new Error("not used in this test");
		},
		getSubagentModel: async () => undefined,
		traces: new SessionTraces(),
		onEvent: () => undefined,
		setMcpStatus: () => undefined,
	};
}

const RETIRED_HOST_TOOLS = [
	"ask_user",
	"set_status",
	"todo",
	"webfetch",
	"ssh",
	"ssh_hosts",
	"show_image",
	"compute_route",
	"bio_databases",
	"bio_environment",
	"bio_env_registry",
];

describe("core tool wiring", () => {
	it("registers no retired host tools or memory tools when extensions own them", async () => {
		const deps = dependencies();
		const tools = buildSessionCustomTools(deps, new PermissionGate(() => undefined), {
			ask: vi.fn(async () => ({ kind: "cancel" as const })),
		}).map((tool) => tool.name);
		for (const name of RETIRED_HOST_TOOLS) expect(tools).not.toContain(name);
		// File memory belongs to pi-core only (T756); observation memory has no tools.
		expect(tools.filter((tool) => tool.startsWith("memory_"))).toEqual([]);
		await deps.runtime.dispose();
	});
});

describe("host event bus (T762)", () => {
	it("is the loader's pi.events: extensions reach the host during init without an inline forwarder", async () => {
		const root = mkdtempSync(join(tmpdir(), "drone-host-bus-"));
		const deps = dependencies();
		const decisions: unknown[] = [];
		const bus = createHostEventBus({ ...deps, onDecision: (_cwd, payload) => decisions.push(payload) }, root);
		const received: unknown[] = [];
		const loader = new DefaultResourceLoader({
			cwd: root,
			agentDir: join(root, "agent"),
			settingsManager: SettingsManager.inMemory({}),
			eventBus: bus,
			noExtensions: true,
			noSkills: true,
			extensionFactories: [
				(pi) => {
					pi.events.on("drone:runtime/v1", (payload) => received.push(payload));
					pi.events.emit("drone:runtime/request/v1", { version: 1 });
					pi.events.emit("drone:decision-record/v1", { id: "d1" });
				},
			],
		});
		await loader.reload();
		expect(received).toEqual([{ version: 1, runtime: deps.runtime }]);
		expect(decisions).toEqual([{ id: "d1" }]);
		await deps.runtime.dispose();
		rmSync(root, { recursive: true, force: true });
	});
});
