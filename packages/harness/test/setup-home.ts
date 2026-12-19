import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

// Tests never touch the real ~/.pi or home: every test file gets a fresh HOME and agentDir, even
// when the developer's shell already sets PI_CODING_AGENT_DIR (T762). The home sits in the ignored
// package cache, not under the temp root, so temp paths are never "home or its ancestor". One
// folder per worker process, emptied per file; folders of workers that are gone are removed.
const cache = join(process.cwd(), "node_modules", ".cache");
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
mkdirSync(cache, { recursive: true });
// Windows: a worker that just exited (or a sibling sweeping the same folder) can still hold its
// files for a moment, so rm gets EPERM/EBUSY; Node's built-in rm retry covers that window.
for (const name of readdirSync(cache)) {
	const pid = Number(/^drone-test-home-(\d+)$/.exec(name)?.[1]);
	if (pid && pid !== process.pid && !alive(pid)) {
		rmSync(join(cache, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
}
const home = join(cache, `drone-test-home-${process.pid}`);
rmSync(home, { recursive: true, force: true });
mkdirSync(home);
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.PI_CODING_AGENT_DIR = join(home, ".pi", "agent");
