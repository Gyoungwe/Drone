import { redactSecrets, stripUrlCredentialsAndQuery } from "@gyoungwe/drone-contracts/scrub-secrets";

/** Redact and bound a scalar diagnostic before it crosses a host boundary. */
export function diagnosticText(value: unknown, max = 600): string {
	if (typeof value !== "string" && typeof value !== "number") return "";
	const scrubbed = redactSecrets(
		stripUrlCredentialsAndQuery(String(value).slice(0, 8192), "[URL omitted]"),
		undefined,
		"[redacted]",
		{ highEntropy: false },
	);
	return scrubbed
		.split("")
		.map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || "<>".includes(c) ? " " : c))
		.join("")
		.slice(0, max);
}
