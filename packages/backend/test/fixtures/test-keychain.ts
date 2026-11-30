import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { KeyProtector } from "../../src/storage/host-signing-key";

/**
 * T666 test stand-in for Electron safeStorage: AES-256-GCM under a random per-instance wrapping key
 * (a different instance cannot open another's file, like a replaced keychain entry). It remembers every
 * plaintext it encrypted so tests can search for the host key, and can be switched to "unavailable".
 */
export interface TestKeychain extends KeyProtector {
	readonly sealed: string[];
	state: { available: boolean; backend?: string };
}

export function testKeychain(state: TestKeychain["state"] = { available: true }): TestKeychain {
	const wrap = randomBytes(32);
	const sealed: string[] = [];
	return {
		sealed,
		state,
		isEncryptionAvailable: () => state.available,
		getSelectedStorageBackend: () => state.backend ?? "gnome_libsecret",
		encryptString(plainText) {
			sealed.push(plainText);
			const iv = randomBytes(12);
			const cipher = createCipheriv("aes-256-gcm", wrap, iv);
			const body = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
			return Buffer.concat([iv, cipher.getAuthTag(), body]);
		},
		decryptString(encrypted) {
			const decipher = createDecipheriv("aes-256-gcm", wrap, encrypted.subarray(0, 12));
			decipher.setAuthTag(encrypted.subarray(12, 28));
			return Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString("utf8");
		},
	};
}

/** The host key the test keychain sealed (base64), plus the encodings a leak search should look for. */
export function keyLeakNeedles(keychain: TestKeychain): string[] {
	return keychain.sealed.flatMap((base64) => {
		const raw = Buffer.from(base64, "base64");
		return [base64, raw.toString("hex"), raw.toString("base64url")];
	});
}
