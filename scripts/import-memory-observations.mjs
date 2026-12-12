import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

// Run offline after stopping the old app. Never derive a writable path from a database row.
const [dbPath, mappingPath, library] = process.argv.slice(2);
if (!dbPath || !mappingPath || !library)
	throw new Error("Expected <memory.db> <trusted-project-map.json> <pi-core/dist/lib.mjs>");
const { importObservations } = await import(pathToFileURL(resolve(library)).href);
const mapping = JSON.parse(readFileSync(mappingPath, "utf8"));
const db = new DatabaseSync(realpathSync(dbPath), { readOnly: true });
try {
	const rows = db.prepare("SELECT * FROM mem_observations ORDER BY id").all();
	const groups = Map.groupBy(rows, (row) => row.project_id);
	const jobs = [];
	for (const [id, entries] of groups) {
		const layer = id === "@global" ? "global" : "project";
		if (entries.some((row) => row.layer && row.layer !== layer))
			throw new Error("Inconsistent observation layer");
		if (!Object.hasOwn(mapping, id)) throw new Error(`Missing trusted destination for ${id}`);
		const target = mapping[id];
		if (layer === "global" && target !== true) throw new Error("Explicit @global: true required");
		const location = layer === "global" ? { layer } : { layer, projectPath: realpathSync(target) };
		if (location.projectPath && !statSync(location.projectPath).isDirectory())
			throw new Error("Project directory required");
		jobs.push({ location, id, entries });
	}
	let inserted = 0;
	let verified = 0;
	for (const { location, id, entries } of jobs) {
		const result = importObservations(location, id, entries);
		inserted += result.inserted;
		verified += result.verified;
	}
	if (verified !== rows.length) throw new Error("Observation count mismatch");
	console.log(JSON.stringify({ exported: rows.length, inserted, verified }));
} finally {
	db.close();
}
