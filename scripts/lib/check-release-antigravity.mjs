import { stat } from "node:fs/promises";
import { join } from "node:path";

/** Verify `pi-antigravity-acp-provider/src/acp/supervisor.mjs` is unpacked outside `app.asar`. */
export async function checkMacAntigravitySupervisor(appPath, source, addCheck) {
	const unpackedRoot = join(appPath, "Contents", "Resources", "app.asar.unpacked");
	try {
		await stat(unpackedRoot);
	} catch {
		return;
	}
	const supervisorPath = join(
		unpackedRoot,
		"node_modules",
		"pi-antigravity-acp-provider",
		"src",
		"acp",
		"supervisor.mjs",
	);
	try {
		await stat(supervisorPath);
		addCheck(
			"mac-antigravity-supervisor",
			"PASS",
			"Drone.app contains unpacked pi-antigravity-acp-provider supervisor.mjs",
			{ source, path: supervisorPath },
		);
	} catch {
		addCheck(
			"mac-antigravity-supervisor",
			"FAIL",
			`missing unpacked pi-antigravity-acp-provider/src/acp/supervisor.mjs in ${source}`,
		);
	}
}
