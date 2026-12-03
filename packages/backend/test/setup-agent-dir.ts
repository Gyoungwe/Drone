import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// getAgentDir() falls back to ~/.pi/agent; a test that forgets to stub it must not read or migrate real data.
process.env.PI_CODING_AGENT_DIR ??= mkdtempSync(join(tmpdir(), "drone-test-agent-"));
