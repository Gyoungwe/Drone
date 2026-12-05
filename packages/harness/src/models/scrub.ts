/**
 * Outbound clean-up for text sent to Jev or the summary model: control characters go, secrets are replaced,
 * whitespace is folded and the result is cut to `limit`. Secrets are replaced before the cut, so a kept head
 * never holds part of one. Every pattern is bounded, so long input stays linear.
 */

export const REDACTED = "[REDACTED]";

const TOKENS =
	"sk-[A-Za-z0-9_-]{10,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|" +
	"xox[abposr]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|" +
	"npm_[A-Za-z0-9]{36}|eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]*";
const SECRET_NAME = "[A-Za-z0-9_-]{0,63}(?:key|token|secret|password|passwd|credential)[A-Za-z0-9_-]{0,63}";

/** In order; capture group 1, when present, is kept and only the rest of the match is replaced. */
const RULES: readonly RegExp[] = [
	/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/g,
	/\b((?:[Bb]earer|[Bb]asic)\s+)[A-Za-z0-9._~+/=:-]{8,}/g,
	new RegExp(`(\\b${SECRET_NAME}\\s*[:=]\\s*)("[^"\\n]{1,512}"?|'[^'\\n]{1,512}'?|[^\\s"',;]{1,512})`, "gi"),
	/(\b[a-z][a-z0-9+.-]{0,15}:\/\/[^\s/@:"']{0,256}:)[^\s/@"']{1,256}(?=@)/gi,
	new RegExp(`\\b(?:${TOKENS})`, "g"),
	/[A-Za-z0-9+/_-]{32,}={0,2}/g,
];

function looksRandom(run: string): boolean {
	return /[0-9]/.test(run) && /[A-Za-z]/.test(run) && !/^[a-z]+(?:[-_][a-z0-9]+)+$/.test(run);
}

function redact(text: string): string {
	let out = text;
	for (const [index, pattern] of RULES.entries()) {
		const lastRule = index === RULES.length - 1;
		out = out.replace(pattern, (match: string, keep: unknown) => {
			if (lastRule && !looksRandom(match)) return match;
			const kept = typeof keep === "string" ? keep : "";
			return match === `${kept}${REDACTED}` ? match : `${kept}${REDACTED}`;
		});
	}
	return out;
}

/** Scrub, fold whitespace and cut to `limit` characters (an ellipsis marks the cut). */
export function scrub(text: string, limit: number): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point.
	const clean = redact(text.replaceAll(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ""))
		.replaceAll(/\s+/g, " ")
		.trim();
	return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}
