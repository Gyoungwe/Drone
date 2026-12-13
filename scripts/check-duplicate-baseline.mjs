import { readFileSync } from "node:fs";

const baseline = 2;
const report = JSON.parse(readFileSync(process.argv[2], "utf8"));
const { clones, sources } = report.statistics.total;
if (!Number.isSafeInteger(sources) || sources <= 0 || !Number.isSafeInteger(clones) || clones < 0) {
	throw new Error("Invalid or empty jscpd report");
}
console.log(`jscpd: ${clones}/${baseline} clones across ${sources} sources`);
if (clones > baseline) throw new Error("Clone baseline exceeded");
