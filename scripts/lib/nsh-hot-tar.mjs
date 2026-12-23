import { gzipSync } from "node:zlib";

const TAR_BLOCK = 512;

function createTarHeader(name, size, typeflag, prefix = "") {
	const header = Buffer.alloc(TAR_BLOCK, 0);
	const octalSize = size.toString(8).padStart(11, "0");
	header.write(name, 0, 100, "utf8");
	header.write(`0000644\x000000000\x000000000\x00${octalSize}\x0000000000000\x00`, 100, 48, "ascii");
	header.fill(0x20, 148, 156);
	header.write(typeflag, 156, 1, "ascii");
	header.write("ustar\x0000", 257, 8, "ascii");
	if (prefix) header.write(prefix, 345, 155, "utf8");
	let sum = 0;
	for (let i = 0; i < TAR_BLOCK; i += 1) sum += header[i];
	header.write(`${sum.toString(8).padStart(6, "0")}\x00 `, 148, 8, "ascii");
	return header;
}

function buildPaxPathRecord(relPath) {
	const tail = ` path=${relPath}\n`;
	let len = Buffer.byteLength(tail, "utf8") + String(Buffer.byteLength(tail, "utf8")).length;
	while (Buffer.byteLength(`${len}${tail}`, "utf8") !== len) len = Buffer.byteLength(`${len}${tail}`, "utf8");
	return Buffer.from(`${len}${tail}`, "utf8");
}

function splitUstarPath(relPath) {
	if (Buffer.byteLength(relPath, "utf8") <= 100) return { prefix: "", name: relPath };
	const idx = relPath.indexOf("/", Math.max(0, relPath.length - 101));
	if (idx > 0) {
		const [prefix, name] = [relPath.slice(0, idx), relPath.slice(idx + 1)];
		if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
			return { prefix, name };
		}
	}
	return null;
}

const padTar = (buf) =>
	buf.length % TAR_BLOCK === 0
		? buf
		: Buffer.concat([buf, Buffer.alloc(TAR_BLOCK - (buf.length % TAR_BLOCK), 0)]);

export function createDeterministicTarGz(entries) {
	const chunks = [];
	for (const relPath of [...entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
		const data = entries.get(relPath);
		const split = splitUstarPath(relPath);
		if (split) {
			chunks.push(createTarHeader(split.name, data.length, "0", split.prefix));
		} else {
			const pax = buildPaxPathRecord(relPath);
			chunks.push(
				createTarHeader("PaxHeader", pax.length, "x"),
				padTar(pax),
				createTarHeader(relPath.slice(-100), data.length, "0"),
			);
		}
		chunks.push(padTar(data));
	}
	chunks.push(Buffer.alloc(TAR_BLOCK * 2, 0));
	return gzipSync(Buffer.concat(chunks), { level: 9 });
}
