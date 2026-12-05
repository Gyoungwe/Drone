import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HarnessHost } from "../../src/extensions/harness-host";

/**
 * A bundled pure Pi extension stand-in under `<dir>/extension-packages/node_modules/@gyoungwe/<name>`:
 * a full entry and a read-only entry registering `tools` (readOnlyHint) with fixed outputs. `onCall`
 * runs inside the extension, so tests can observe that a call reached it.
 */
export async function bundledExtensionHarness(
	dir,
	name,
	tools,
	{ outputs = {}, onCall, deferred = [] } = {},
) {
	const modules = join(dir, "extension-packages", "node_modules");
	const root = join(modules, "@gyoungwe", name);
	await mkdir(join(root, "dist"), { recursive: true });
	const pi = { extensions: ["./dist/index.mjs", "./dist/index.readonly.mjs"] };
	await writeFile(
		join(root, "package.json"),
		JSON.stringify({ name: `@gyoungwe/${name}`, version: "1.0.0", pi }),
	);
	await writeFile(join(root, "dist", "index.mjs"), "export default function () {}\n");
	const callKey = `__bundledExtensionCalls_${name.replaceAll(/\W/g, "_")}`;
	globalThis[callKey] = onCall ?? (() => undefined);
	await writeFile(
		join(root, "dist", "index.readonly.mjs"),
		`const OUTPUTS = ${JSON.stringify(outputs)};
const DEFERRED = new Set(${JSON.stringify(deferred)});
export default function (pi) {
 for (const name of ${JSON.stringify(tools)})
  pi.registerTool({
   name, label: name, description: "Read-only stand-in for " + name,
   annotations: { readOnlyHint: true },
   ...(DEFERRED.has(name) ? { exposure: "deferred" } : {}),
   parameters: { type: "object", properties: {}, additionalProperties: true },
   async execute(_id, params) {
    globalThis[${JSON.stringify(callKey)}](name, params);
    return { content: [{ type: "text", text: OUTPUTS[name] ?? name + ": ok" }] };
   },
  });
}
`,
	);
	return new HarnessHost({ roots: () => [modules], agentDir: () => dir, keyProtector: () => undefined });
}
