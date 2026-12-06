import { Type } from "typebox";

/** Shared 64-char lowercase hex SHA-256 digest schema for host-api contracts. */
export const Sha256Schema = Type.String({ pattern: "^[0-9a-f]{64}$" });

/** Shared non-empty working directory path schema for host-api contracts. */
export const CwdSchema = Type.String({ minLength: 1, maxLength: 4096 });
