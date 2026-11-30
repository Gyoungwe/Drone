/**
 * Secret patterns for the outbound command copy (see scrub.ts). Every pattern starts at a literal or a
 * word boundary and its repeats are bounded, so 100k-char input stays linear.
 */

export type SecretKind = "privateKey" | "authHeader" | "secretFlag" | "secretAssignment";
export type TokenKind = "urlCredential" | "knownToken" | "highEntropy";

export const REDACTED = "[REDACTED]";

const QUOTED_OR_WORD = `("[^"]*"?|'[^']*'?|[^\\s"';&|]+)`;
const SECRET_FLAGS =
	"password|passwd|pass|token|api-key|apikey|access-token|auth-token|secret|client-secret|secret-key|access-key";
const SECRET_NAME =
	"[A-Za-z0-9_]{0,63}(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|CREDENTIAL)[A-Za-z0-9_]{0,63}";
const SECRET_HEADER = "(?:[A-Za-z0-9]{1,20}-){0,4}(?:api-?key|token|secret|cookie|password|passwd)";
const JSON_SECRET =
	"api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|client[_-]?secret|private[_-]?key|password|passwd";
const CONFIG_SECRET = "[^\\s=]{0,128}(?:secret|token|password|passwd|_auth|key)[^\\s=]{0,128}";
const TOKENS = [
	"sk-[A-Za-z0-9_-]{10,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}",
	"xox[abposr]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}",
	"eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]*",
].join("|");

/** In order. A capture group 1 (flag or header name) is kept and only the rest of the match redacted. */
const SECRET_RULES: readonly (readonly [SecretKind | TokenKind, RegExp])[] = [
	[
		"privateKey",
		/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/g,
	],
	["authHeader", /\b((?:[Bb]earer|[Bb]asic)\s+)[A-Za-z0-9._~+/=:-]{8,}/g],
	// Any other scheme (`token`, `Digest`, none): the scheme word stays, the credential after it goes.
	[
		"authHeader",
		/\b(Authorization\s*:\s*(?!(?:Bearer|Basic)\s)(?:[A-Za-z][A-Za-z0-9-]{0,19}\s+)?)[^\s"']+/gi,
	],
	["authHeader", new RegExp(`\\b(${SECRET_HEADER}\\s*:\\s*)[^\\s"']+`, "gi")],
	[
		"secretFlag",
		new RegExp(`(--(?!no-)(?:[a-z]{1,12}-)?(?:${SECRET_FLAGS})(?:=|\\s+))${QUOTED_OR_WORD}`, "gi"),
	],
	// -p<value> is a password only for the mysql family; elsewhere -p means port, parents, preserve…
	[
		"secretFlag",
		new RegExp(
			`(\\b(?:mysql|mysqldump|mysqladmin|mariadb|mariadb-dump)\\b[^\\n;&|]{0,500}?\\s-p)${QUOTED_OR_WORD}`,
			"g",
		),
	],
	[
		"secretFlag",
		new RegExp(`(\\b(?:docker|podman)\\s+login\\b[^\\n;&|]{0,500}?\\s-p\\s*)${QUOTED_OR_WORD}`, "g"),
	],
	["secretFlag", new RegExp(`(\\bsshpass\\s+-p\\s*)${QUOTED_OR_WORD}`, "g")],
	["secretFlag", new RegExp(`(\\bredis-cli\\b[^\\n;&|]{0,500}?\\s-a\\s+)${QUOTED_OR_WORD}`, "g")],
	["secretFlag", new RegExp(`(\\s-pass(?:in|out)?\\s+pass:)${QUOTED_OR_WORD}`, "g")],
	["secretFlag", /(\bcurl\b[^\n;&|]{0,500}?\s(?:-u\s*|--user(?:=|\s+))["']?[^\s:"']{0,128}:)[^\s"']+/g],
	[
		"secretFlag",
		new RegExp(`(\\bconfig(?:ure)?\\s+set\\s+${CONFIG_SECRET}(?:=|\\s+))${QUOTED_OR_WORD}`, "gi"),
	],
	["secretAssignment", new RegExp(`\\b(${SECRET_NAME}=)${QUOTED_OR_WORD}`, "gi")],
	["secretAssignment", new RegExp(`(["'](?:${JSON_SECRET})["']\\s*:\\s*)("[^"]*"?|'[^']*'?)`, "gi")],
	["urlCredential", /(\b[a-z][a-z0-9+.-]{0,15}:\/\/[^\s/@:"']{0,256}:)[^\s/@"']{1,256}(?=@)/gi],
	// A user part of 20+ chars with no password is a token used as the user (`https://<token>@host`).
	["urlCredential", /(\b[a-z][a-z0-9+.-]{0,15}:\/\/)[^\s/@:"'[]{20,256}(?=@)/gi],
	["knownToken", new RegExp(`\\b(?:${TOKENS})`, "g")],
];

// Base64/url-safe runs of 32+ that mix upper, lower and digits, then runs of 32+ letters and digits that
// mix both (hashes, lowercase keys); plain words, kebab names and paths pass.
const HIGH_ENTROPY: readonly (readonly [RegExp, (run: string) => boolean])[] = [
	[/[A-Za-z0-9+_-]{32,}={0,2}/g, (run) => /[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run)],
	[/[A-Za-z0-9]{32,}/g, (run) => /[0-9]/.test(run) && /[A-Za-z]/.test(run)],
];

/** Replace secrets with REDACTED, keeping flag and header names; `count` is told each kind replaced. */
export function redactSecrets(text: string, count: (kind: SecretKind | TokenKind) => void): string {
	let out = text;
	for (const [kind, pattern] of SECRET_RULES)
		out = out.replace(pattern, (match: string, keep: unknown) => {
			const kept = typeof keep === "string" ? keep : "";
			if (match === `${kept}${REDACTED}`) return match; // already redacted by an earlier rule
			count(kind);
			return `${kept}${REDACTED}`;
		});
	for (const [pattern, looksRandom] of HIGH_ENTROPY)
		out = out.replace(pattern, (run) => {
			if (!looksRandom(run)) return run;
			count("highEntropy");
			return REDACTED;
		});
	return out;
}
