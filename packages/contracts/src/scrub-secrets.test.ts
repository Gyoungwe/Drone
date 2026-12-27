import { expect, it } from "vitest";
import {
	REDACTED,
	redactRecall,
	redactRecallText,
	redactSecrets,
	scrubSecrets,
	scrubText,
	stripUrlCredentialsAndQuery,
} from "./scrub-secrets.ts";

it("preserves Drone rules: Google ya29./1//, pk-/rk-, AUTH_KEY_NAME, and linear PEM tail stripping", () => {
	const input = [
		"ya29.a0AfB_byC1234567890",
		"1//0gRefreshToken_1234567890",
		"pk-liveSecret123456",
		"rk-restricted123456",
		"auth=sec1",
		"x-auth: sec2",
		'{"auth":"sec3"}',
		"author: Alice",
		"oauth: github",
		'{"oauth":"github"}',
	].join(" ");
	const scrubbed = redactSecrets(input, undefined, REDACTED, { highEntropy: false });
	for (const leaked of [
		"ya29.a0AfB_byC1234567890",
		"1//0gRefreshToken_1234567890",
		"pk-liveSecret123456",
		"rk-restricted123456",
		"sec1",
		"sec2",
		"sec3",
	]) {
		expect(scrubbed).not.toContain(leaked);
	}
	expect(scrubbed).toContain("author: Alice");
	expect(scrubbed).toContain("oauth: github");
	expect(scrubbed).toContain('{"oauth":"github"}');

	const pemTail = `prefix\n${"M".repeat(32)}\n${"N".repeat(32)}\n-----END RSA PRIVATE KEY-----`;
	expect(redactSecrets(pemTail, undefined, REDACTED, { highEntropy: false })).toBe(`prefix\n${REDACTED}`);

	const pemWhitespace = "-----begin rsa\tprivate key-----\nBODY\n-----end rsa\tprivate key-----";
	expect(redactSecrets(pemWhitespace, undefined, REDACTED, { highEntropy: false })).toBe(REDACTED);
});

it("absorbs drone-plugins rules: single/double escaped JSON, credential/_value suffixes, and single/double dash flags", () => {
	const escapedSingle = String.raw`{\"password\":\"my\\\"escaped\\\"pw\",\"api_key_value\":\"val123\",\"svc_credential\":\"cred777\"}`;
	const escapedDouble = String.raw`{\\"client_secret_raw\\":\\"dbl_secret_42\\",\\"auth_token_1\\":\\"tok_99\\"}`;
	const escapedSingleQuote = String.raw`{\'db_passwd\':\'sq_secret_55\'} {\'access_key_val\':\'sq_val_66\'}`;
	const flags =
		"cli -token single_dash_tok --api_key underscore_val -password mypass --client_secret csec -passin pass:openssl_pw";
	const quotedEq = `{"AUTH_SECRET"="eq_secret_val","RAW_TOKEN"=raw_tok_val,"CREDENTIAL_TEXT":"ctext_88"}`;

	for (const [sample, leaks] of [
		[escapedSingle, ["escaped", "val123", "cred777"]],
		[escapedDouble, ["dbl_secret_42", "tok_99"]],
		[escapedSingleQuote, ["sq_secret_55", "sq_val_66"]],
		[flags, ["single_dash_tok", "underscore_val", "mypass", "csec", "openssl_pw"]],
		[quotedEq, ["eq_secret_val", "raw_tok_val", "ctext_88"]],
	] as const) {
		const out = redactSecrets(sample, undefined, REDACTED, { highEntropy: false });
		for (const leak of leaks) {
			expect(out).not.toContain(leak);
		}
		expect(out).toContain(REDACTED);
	}

	const benign =
		'{"passwordPolicy":"strict","tokenCount":42,"maxTokens":4096,"secretCount":0,"hasPassword":true,"publicKey":"ssh-rsa-pub"}';
	expect(redactSecrets(benign, undefined, REDACTED, { highEntropy: false })).toBe(benign);

	// Quoted-key `=` assignments must preserve surrounding `,` / `}` delimiters and not double-count.
	let count = 0;
	expect(
		redactSecrets(
			'{"password"="real_secret","RAW_TOKEN"=raw_tok_val,"user"="alice"}',
			() => {
				count += 1;
			},
			REDACTED,
			{ highEntropy: false },
		),
	).toBe(`{"password"=${REDACTED},"RAW_TOKEN"=${REDACTED},"user"="alice"}`);
	expect(count).toBe(2);

	// Escaped backslashes before closing `\"` must not swallow subsequent JSON fields.
	expect(
		redactSecrets(String.raw`{\"password\":\"abc\\\\\",\"user\":\"alice\"}`, undefined, REDACTED, {
			highEntropy: false,
		}),
	).toBe(String.raw`{\"password\":[REDACTED],\"user\":\"alice\"}`);

	// Colon-separated `pass` / `db_pass` are redacted, while ordinary words like `passed:` / `bypass:` stay intact.
	expect(
		redactSecrets("passed: 120 bypass: true compass: north db_pass: s3cr3t pass: p4ss", undefined, REDACTED, {
			highEntropy: false,
		}),
	).toBe(`passed: 120 bypass: true compass: north db_pass: ${REDACTED} pass: ${REDACTED}`);
});

it("redacts Authorization headers once without double-redacting scheme via secretAssignment", () => {
	const cases: ReadonlyArray<readonly [string, string]> = [
		["Authorization: Bearer tok_secret_999", `Authorization: Bearer ${REDACTED}`],
		["Authorization: Basic dXNlcjpwYXNz", `Authorization: Basic ${REDACTED}`],
		["Authorization: token tok_secret_999", `Authorization: token ${REDACTED}`],
		["Authorization: Digest deadbeef1234", `Authorization: Digest ${REDACTED}`],
		["Proxy-Authorization: Basic dXNlcjpwYXNz", `Proxy-Authorization: Basic ${REDACTED}`],
		["Proxy-Authorization: raw_proxy_secret", `Proxy-Authorization: ${REDACTED}`],
		[
			"Authorization: raw-opaque-token\nHost: api.example.com",
			`Authorization: ${REDACTED}\nHost: api.example.com`,
		],
		["Authorization: raw-opaque-token status=401", `Authorization: ${REDACTED} status=401`],
		[
			"Proxy-Authorization: raw-proxy-secret\nHost: api.example.com",
			`Proxy-Authorization: ${REDACTED}\nHost: api.example.com`,
		],
	];
	for (const [input, expected] of cases) {
		const counts: Record<string, number> = {};
		const out = redactSecrets(
			input,
			(kind) => {
				counts[kind] = (counts[kind] ?? 0) + 1;
			},
			REDACTED,
			{ highEntropy: false },
		);
		expect(out).toBe(expected);
		expect(out).not.toContain(`${REDACTED} ${REDACTED}`);
		expect(counts.authHeader).toBe(1);
		expect(counts.secretAssignment ?? 0).toBe(0);
	}

	// JSON, YAML/JS quoted, `=`, and prefixed X_AUTHORIZATION assignments remain redacted.
	expect(
		redactSecrets(
			'{"authorization":"json_secret"} authorization=eq_secret authorization: "my_secret" authorization: \'sq_secret\' X_AUTHORIZATION: my_secret',
			undefined,
			REDACTED,
			{ highEntropy: false },
		),
	).toBe(
		`{"authorization":${REDACTED}} authorization=${REDACTED} authorization: ${REDACTED} authorization: ${REDACTED} X_AUTHORIZATION: ${REDACTED}`,
	);
});

it("preserves benign English Basic phrases and Bearer token meta-words while strictly redacting real credentials", () => {
	for (const benign of [
		"Basic visualization defaults: warm paper backdrop, colorblind-safe Okabe-Ito palette",
		"Basic bioinformatics workflow",
		"basic statistical analysis",
		"Basic Visualization Defaults",
		"Basic Bioinformatics Workflow",
		"Basic Colorblind-safe Palette",
		"Basic scRNA-seq pipeline",
		"body contains a authorization header or Bearer token",
		"Use Bearer tokens when calling the API",
		"See Bearer token.",
		"Use (Bearer token) for auth",
		'{"hint": "requires Bearer token"}',
	]) {
		expect(redactSecrets(benign, undefined, REDACTED, { highEntropy: false })).toBe(benign);
	}

	const sensitive: ReadonlyArray<readonly [string, string]> = [
		["Basic dXNlcjpwYXNz", `Basic ${REDACTED}`],
		["Basic dXNlcjpwYXNzMTIzNA==", `Basic ${REDACTED}`],
		["basic dXNlcjpwYXNzMTIzNA==", `basic ${REDACTED}`],
		["BASIC\tdXNlcjpwYXNz", `BASIC\t${REDACTED}`],
		["Basic   YWJj_ZGVm-1234", `Basic   ${REDACTED}`],
		['Basic "abc"', `Basic ${REDACTED}`],
		["Basic 'abc'", `Basic ${REDACTED}`],
		[String.raw`Basic \"abc\"`, `Basic ${REDACTED}`],
		[String.raw`Basic \\"abc\\"`, `Basic ${REDACTED}`],
		["Authorization: Basic dXNlcjpwYXNz", `Authorization: Basic ${REDACTED}`],
		["authorization:   basic\tdXNlcjpwYXNz", `authorization:   basic\t${REDACTED}`],
		["Proxy-Authorization: Basic dXNlcjpwYXNz", `Proxy-Authorization: Basic ${REDACTED}`],
		["Proxy-Authorization: Bearer sk-live-12345678", `Proxy-Authorization: Bearer ${REDACTED}`],
		['Authorization: Basic "abc"', `Authorization: Basic ${REDACTED}`],
		[String.raw`Authorization: Basic \"abc\"`, `Authorization: Basic ${REDACTED}`],
		["Authorization: Basic visualization", `Authorization: Basic ${REDACTED}`],
		["Bearer sk-live-12345678", `Bearer ${REDACTED}`],
		["bearer\tsk-live-12345678", `bearer\t${REDACTED}`],
		["Bearer abc12345", `Bearer ${REDACTED}`],
		["Bearer token-123", `Bearer ${REDACTED}`],
		["Bearer token.secret12345", `Bearer ${REDACTED}`],
		["Bearer tokens.secret12345", `Bearer ${REDACTED}`],
		["Bearer token:secret12345", `Bearer ${REDACTED}`],
		["Bearer token!secret12345", `Bearer ${REDACTED}`],
		["Bearer token)secret123", `Bearer ${REDACTED}`],
		["Bearer token]secret123", `Bearer ${REDACTED}`],
		["Bearer token}secret123", `Bearer ${REDACTED}`],
		['Bearer "token"', `Bearer ${REDACTED}`],
		[String.raw`Bearer \"token\"`, `Bearer ${REDACTED}`],
		['Bearer "eyJhbGci..."', `Bearer ${REDACTED}`],
		[String.raw`Bearer \"eyJhbGci...\"`, `Bearer ${REDACTED}`],
		[String.raw`Bearer \\"eyJhbGci...\\"`, `Bearer ${REDACTED}`],
		["Authorization: Bearer token", `Authorization: Bearer ${REDACTED}`],
		["Authorization: Bearer tokens", `Authorization: Bearer ${REDACTED}`],
		['{"header": "Basic dXNlcjpwYXNz"}', `{"header": "Basic ${REDACTED}"}`],
	];
	for (const [input, expected] of sensitive) {
		expect(redactSecrets(input, undefined, REDACTED, { highEntropy: false })).toBe(expected);
	}
});

it("supports keepPrefix option and preserves all exported aliases", () => {
	expect(scrubSecrets).toBe(redactSecrets);
	expect(redactRecall).toBe(redactRecallText);
	expect(
		redactSecrets("token=abc123", undefined, "[redacted]", { highEntropy: false, keepPrefix: false }),
	).toBe("[redacted]");
	expect(scrubText("Authorization: Bearer tok_secret_999\u0000\nnext", 40)).not.toContain("tok_secret_999");
	expect(stripUrlCredentialsAndQuery("https://u:p@example.com/p?k=1#frag")).toBe("https://example.com/p");
	expect(redactRecall("https://u:p@example.com/p?k=1#frag -token secret123")).toBe(
		"https://example.com/p -token [redacted]",
	);
});

it("stays strictly linear O(N) on 100KB adversarial inputs (< 500ms)", () => {
	const adversarialInputs = [
		"A".repeat(100_000),
		`${"A".repeat(64)}\n`.repeat(1_600),
		`{"password":"${"\\".repeat(100_000)}`,
		`{\\"password\\":\\"${"\\".repeat(100_000)}`,
		`{\\"password\\":\\"${"a\\".repeat(50_000)}`,
		`{\\'password\\':\\'${"\\".repeat(100_000)}`,
		`--token ${"a".repeat(100_000)}`,
		`curl ${"x".repeat(100_000)} -u user:pass`,
		`Authorization:${" ".repeat(100_000)}Bearer tok`,
		`Authorization: Bearer${" ".repeat(100_000)}tok`,
		`Basic ${"a".repeat(100_000)}`,
		`Basic ${"A".repeat(100_000)}`,
		`Basic${" ".repeat(50_000)}${"a".repeat(50_000)}`,
		"Basic ".repeat(15_000),
		String.raw`Basic \"${"\\".repeat(50_000)}`,
		`Bearer${" ".repeat(50_000)}token`,
		"Bearer token ".repeat(10_000),
		String.raw`Bearer \"${"a\\".repeat(50_000)}`,
	];

	const start = performance.now();
	for (const sample of adversarialInputs) {
		redactSecrets(sample, undefined, REDACTED, { highEntropy: false });
	}
	const elapsedMs = performance.now() - start;
	expect(elapsedMs).toBeLessThan(500);
});
