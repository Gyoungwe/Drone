import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const library = resolve(process.argv[2]);
const home = mkdtempSync(join(tmpdir(), "pi-observation-"));
try {
	const agent = join(home, "agent");
	const project = join(home, "project");
	mkdirSync(project);
	const dbPath = join(home, "backup.db");
	const map = join(home, "trusted.json");
	const db = new DatabaseSync(dbPath);
	db.exec(
		"CREATE TABLE mem_observations(id INTEGER PRIMARY KEY,project_id TEXT,title TEXT,body TEXT,kind TEXT,layer TEXT)",
	);
	const add = db.prepare("INSERT INTO mem_observations VALUES(?,?,?,?,?,?)");
	add.run(1, "old", "Format", "TSV", "note", null);
	add.run(2, "old", "Format", "", "change", "project");
	add.run(3, "@global", "Citation", "APA", "note", "global");
	db.close();
	const backup = readFileSync(dbPath);
	writeFileSync(map, JSON.stringify({ old: project, "@global": true }));
	const run = () =>
		JSON.parse(
			execFileSync(process.execPath, ["scripts/import-memory-observations.mjs", dbPath, map, library], {
				env: { HOME: home, PI_CODING_AGENT_DIR: agent },
			}).toString(),
		);
	for (const inserted of [3, 0]) {
		const result = run();
		assert.deepEqual(result, { exported: 3, inserted, verified: 3 });
		console.log(result);
	}
	assert.deepEqual(readFileSync(dbPath), backup);
	const { listMemories } = await import(pathToFileURL(library).href);
	const read = (loc) =>
		listMemories(loc)
			.entries.map((entry) => [entry.name, entry.body])
			.sort();
	assert.deepEqual(read({ layer: "project", projectPath: project }), [
		["Format", ""],
		["Format", "TSV"],
	]);
	assert.deepEqual(read({ layer: "global", globalDir: join(agent, "pi-core", "memory") }), [
		["Citation", "APA"],
	]);
} finally {
	rmSync(home, { recursive: true, force: true });
}
