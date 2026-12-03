import { realpath } from "node:fs/promises";
import { relative } from "node:path";
import type { SandboxRunPort } from "../../extensions/sandbox-run-tool";
import { describeContainerExecution, prepareSandboxRunDirectory } from "./execution";
import { ContainerSandboxRunner } from "./runner";

/**
 * `compute_sandbox_run` over the host's local container engine: only an already cached image whose
 * id matches the request runs, nothing is pulled, network is off and the run directory is the only
 * writable mount.
 */
export function containerSandboxPort(): SandboxRunPort {
	return {
		async run(projectRoot, input, signal) {
			const workspace = await realpath(projectRoot);
			const available = await describeContainerExecution();
			if (!available.runtime || !available.images[input.language])
				throw new Error("Configured language container image is not cached; no image was pulled");
			if (available.images[input.language] !== input.image)
				throw new Error("Requested image does not match the configured cached language image");
			const runDirectory = relative(workspace, input.runDirectory);
			await prepareSandboxRunDirectory(workspace, runDirectory, signal);
			const runner = await ContainerSandboxRunner.create({
				runtime: available.runtime,
				projectRoot: workspace,
				pythonImage: input.image,
				rImage: input.image,
			});
			if (!runner) throw new Error("Container runtime became unavailable");
			return runner.run({ ...input, runDirectory, ...(signal ? { signal } : {}) });
		},
	};
}
