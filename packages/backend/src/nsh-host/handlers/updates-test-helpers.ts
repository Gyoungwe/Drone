import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { gzipSync } from "node:zlib";

const TAR_BLOCK = 512;

export function makeTestKeyPair() {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	return {
		privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
		publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
	};
}

export function makeSingleFileTarGz(relPath: string, content: string): Buffer {
	const data = Buffer.from(content, "utf8");
	const header = Buffer.alloc(TAR_BLOCK, 0);
	header.write(relPath, 0, 100, "utf8");
	const octalSize = data.length.toString(8).padStart(11, "0");
	header.write(`0000644\x000000000\x000000000\x00${octalSize}\x0000000000000\x00`, 100, 48, "ascii");
	header.fill(0x20, 148, 156);
	header.write("0", 156, 1, "ascii");
	header.write("ustar\x0000", 257, 8, "ascii");
	let sum = 0;
	for (let i = 0; i < TAR_BLOCK; i += 1) sum += header[i] ?? 0;
	header.write(`${sum.toString(8).padStart(6, "0")}\x00 `, 148, 8, "ascii");
	const padLen = data.length % TAR_BLOCK === 0 ? 0 : TAR_BLOCK - (data.length % TAR_BLOCK);
	return gzipSync(Buffer.concat([header, data, Buffer.alloc(padLen, 0), Buffer.alloc(TAR_BLOCK * 2, 0)]));
}

export function signHotManifest(
	version: string,
	seq: number,
	tarball: Buffer,
	privateKeyPem: string,
	minShellVersion = "0.40.0",
) {
	const filename = `drone-nsh-core-${version}.tgz`;
	const sha256 = createHash("sha256").update(tarball).digest("hex");
	const manifest = {
		schemaVersion: 1,
		version,
		seq,
		keyId: "v1",
		publishedAt: "2026-12-15T00:00:00.000Z",
		minShellVersion,
		bundle: { filename, sha256, bytes: tarball.byteLength },
		notes: `Release ${version}`,
	};
	const rawManifest = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	const sigBase64 = sign(null, rawManifest, privateKeyPem).toString("base64");
	return { filename, rawManifest, sigBase64 };
}
