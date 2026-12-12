import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MCP_STATUS_EVENT } from "../mcp/native-extension";
import { createDroneRuntime } from "../runtime";
import { SessionTraces } from "../session/traces";
import {
	buildSessionCustomTools,
	buildSessionExtensionFactories,
	createHostEventBus,
	type SessionExtensionDependencies,
} from "./extensions";
import { DefaultResourceLoader, SettingsManager } from "./sdk";

function dependencies(): SessionExtensionDependencies {
	return {
		runtime: createDroneRuntime(),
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
		const tools = buildSessionCustomTools(deps).map((tool) => tool.name);
		for (const name of RETIRED_HOST_TOOLS) expect(tools).not.toContain(name);
		// File memory belongs to pi-core only (T756); observation memory has no tools.
		expect(tools.filter((tool) => tool.startsWith("memory_"))).toEqual([]);
		await deps.runtime.dispose();
	});
});

describe("host event bus (T762)", () => {
	it("is the loader's pi.events: extensions reach the host during init without an inline forwarder", async () => {
		const root = mkdtempSync(join(tmpdir(), "drone-host-bus-"));
		const received: Array<{ cwd: string; status: unknown }> = [];
		const deps = {
			...dependencies(),
			setMcpStatus: (cwd: string, status: unknown) => received.push({ cwd, status }),
		};
		const bus = createHostEventBus(deps, root);
		const status = { servers: [] };
		const loader = new DefaultResourceLoader({
			cwd: root,
			agentDir: join(root, "agent"),
			settingsManager: SettingsManager.inMemory({}),
			eventBus: bus,
			noExtensions: true,
			noSkills: true,
			extensionFactories: [
				(pi) => {
					pi.events.emit(MCP_STATUS_EVENT, status);
				},
			],
		});
		await loader.reload();
		expect(received).toEqual([{ cwd: root, status }]);
		await deps.runtime.dispose();
		rmSync(root, { recursive: true, force: true });
	});
});

it("leaves memory hooks to pi-core", async () => {
	const deps = dependencies();
	expect(
		buildSessionExtensionFactories(deps, "/tmp/project", undefined).map((ext) => ext.name),
	).not.toContain("memory");
	await deps.runtime.dispose();
});
