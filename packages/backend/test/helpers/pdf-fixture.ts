export function pdf() {
	let data = "%PDF-1.4\n";
	const offsets = [];
	for (const obj of [
		"<</Type/Catalog/Pages 2 0 R>>",
		"<</Type/Pages/Kids [3 0 R]/Count 1>>",
		"<</Type/Page/Parent 2 0 R/MediaBox [0 0 400 600]/Resources <<>>>>",
		"<</Title (Sample Research Article)/Author (Sample Author)>>",
	]) {
		offsets.push(data.length);
		data += `${offsets.length} 0 obj\n${obj}\nendobj\n`;
	}
	return `${data}xref\n0 5\n0000000000 65535 f \n${offsets.map((x) => `${String(x).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<</Size 5/Root 1 0 R/Info 4 0 R>>\nstartxref\n${data.length}\n%%EOF\n`;
}
