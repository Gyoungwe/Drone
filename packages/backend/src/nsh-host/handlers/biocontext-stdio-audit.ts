import { isBlockedConnectorVendor } from "./connectors-registry-parsers";
import { validateHttpsUrl } from "./mcp-validation";
import { isBlockedMcpHost } from "./settings-guards";
import { hasControlChars } from "./skills-security";

const UNSAFE_CMD_RE = /[;|&$`<>'"!?*]/;
const UNSAFE_SPEC_RE = /(?:file:|git\+|https?:\/\/|ssh:\/\/|ftp:\/\/|data:|javascript:)/i;
const SAFE_BIO_PYPI_RE =
	/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:\[[A-Za-z0-9,_-]{1,32}\])?(?:@[A-Za-z0-9._-]{1,32}|==[0-9A-Za-z._-]{1,32})?$/;
const SAFE_BIO_NPM_RE =
	/^(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:@[A-Za-z0-9._-]{1,32})?$/;
const ALLOWED_BIO_CMDS = new Set(["uvx", "npx", "uv"]);
const BLOCKED_FLAGS = new Set(
	"-e --eval --print -r --require --import --loader --experimental-loader -c --call --command --shell --exec -m --module --script --python --project --directory --cwd --constraints --overrides --env-file --spec --index-url --extra-index-url --default-index --index -i --find-links -f --with-editable --editable --with-requirements --requirement --config-file --config --userconfig --registry --privileged --volume --mount --net --network".split(
		" ",
	),
);
const BLOCKED_INTERPRETER_RE =
	/^(?:python(?:\d*(?:\.\d+)*[a-z]*)?|ipython\d*|jupyter(?:-[a-z0-9_-]+)?|pypy\d*|xonsh|bpython|ptpython|sh|bash|zsh|dash|fish|cmd|powershell|pwsh|perl|ruby|node|nodejs|deno|bun|bunx|tsx|ts-node|jiti|esno|php|lua|awk|gawk|osascript|env|uv|uvx|pip\d*|pipx|pdm|hatch|poetry|tox|nox|conda|mamba|micromamba|npm|npx|pnpm|pnpx|yarn|yarnpkg|corepack|cross-env|shx|zx|rimraf|concurrently|npm-run-all|dotenv|dotenv-cli|python-dotenv|env-cmd|execa|shelljs|just|pm2|nodemon|honcho|invoke|poethepoet|poe|pre-commit|pytest|serve|http-server|open|xdg-open|rm|sudo|xargs|find|curl|wget|ssh|git|docker|podman)(?:\.exe|\.cmd|\.bat)?$/i;
const SAFE_POST_SUBCMD_RE =
	/^(?:run|mcp|serve|server|start|stdio|run-server|tooluniverse-smcp(?:-server)?)$/i;
const SAFE_POST_BOOL_FLAGS = new Set([
	"--stdio",
	"--read-only",
	"--readonly",
	"--quiet",
	"-q",
	"--verbose",
	"-v",
	"--no-color",
]);
const SAFE_POST_VALUE_FLAGS = new Set(["--transport", "--host", "--port", "--mode", "--log-level"]);
const PYPI_SPEC_FLAGS = new Set(["--from", "--with", "-w"]);
const NPX_SAFE_SHORT_FLAGS = new Set(["-y", "-q", "-v"]);
const UV_SAFE_SHORT_FLAGS = new Set(["-q", "-v"]);
const NPX_PASSTHROUGH_FLAGS = new Set(["-y", "--yes", "-q", "--quiet", "-v", "--verbose"]);
const UV_PASSTHROUGH_FLAGS = new Set(["-q", "--quiet", "-v", "--verbose"]);

export function unwrapNpxMcpRemote(command: string, args: readonly string[]): string | null {
	if (command.trim().toLowerCase() !== "npx") return null;
	const candidate =
		args.length === 2 && args[0] === "mcp-remote"
			? args[1]
			: args.length === 3 && (args[0] === "-y" || args[0] === "--yes") && args[1] === "mcp-remote"
				? args[2]
				: undefined;
	if (!candidate) return null;
	try {
		const valid = validateHttpsUrl(candidate, { allowLoopback: false });
		return isBlockedMcpHost(new URL(valid).hostname) || isBlockedConnectorVendor([valid]) ? null : valid;
	} catch {
		return null;
	}
}

const stripPkgToken = (tok: string): string =>
	(tok.split(/[\\/]/).at(-1) ?? tok).toLowerCase().replace(/(?!^)(?:@|==|\[).*$/u, "");

function auditPreSpecValue(cmd: string, flag: string, val: string): string | null {
	const valBase = stripPkgToken(val);
	if (BLOCKED_INTERPRETER_RE.test(valBase)) return `Interpreter blocked: ${valBase}`;
	if (PYPI_SPEC_FLAGS.has(flag))
		return SAFE_BIO_PYPI_RE.test(val) ? null : `Unsafe package spec for ${flag}: ${val}`;
	if (flag === "--package") return SAFE_BIO_NPM_RE.test(val) ? null : `Unsafe npm package spec: ${val}`;
	return `Unsupported ${cmd} flag: ${flag}`;
}

function auditPrePositionalFlag(cmd: string, arg: string): { err?: string; takesNext?: string } {
	const eqIdx = arg.indexOf("=");
	const flag = (eqIdx >= 0 ? arg.slice(0, eqIdx) : arg).toLowerCase();
	const val = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;
	if (BLOCKED_FLAGS.has(flag)) return { err: `Code-exec flag blocked: ${flag}` };
	if (!arg.startsWith("--")) {
		if (arg.length !== 2) return { err: `Bundled or attached short flag blocked: ${arg}` };
		if (cmd === "npx" && arg === "-p") return { takesNext: "--package" };
		if ((cmd === "uvx" || cmd === "uv") && arg === "-w") return { takesNext: "-w" };
		const allowed = cmd === "npx" ? NPX_SAFE_SHORT_FLAGS : UV_SAFE_SHORT_FLAGS;
		return allowed.has(arg) ? {} : { err: `Unsupported short flag blocked: ${arg}` };
	}
	if (val !== undefined) return { err: auditPreSpecValue(cmd, flag, val) ?? undefined };
	if (PYPI_SPEC_FLAGS.has(flag) && cmd !== "npx") return { takesNext: flag };
	if (flag === "--package" && cmd === "npx") return { takesNext: flag };
	const passthrough = cmd === "npx" ? NPX_PASSTHROUGH_FLAGS : UV_PASSTHROUGH_FLAGS;
	return passthrough.has(flag) ? {} : { err: `Unsupported ${cmd} flag: ${flag}` };
}

function validateSafePostFlagValue(flag: string, val: string): string | null {
	if (flag === "--transport") return val.toLowerCase() === "stdio" ? null : `Unsupported transport: ${val}`;
	if (flag === "--host")
		return val === "127.0.0.1" || val.toLowerCase() === "localhost" ? null : `Unsafe host: ${val}`;
	if (flag === "--port") {
		if (!/^\d{4,5}$/.test(val)) return `Invalid port: ${val}`;
		const n = Number(val);
		return n >= 1024 && n <= 65535 ? null : `Port out of range: ${val}`;
	}
	return /^[A-Za-z0-9_-]{1,24}$/.test(val) ? null : `Invalid ${flag} value: ${val}`;
}

function auditPostPositionalArg(
	arg: string,
	state: { hasSubcmd: boolean; expectPostFlag?: string },
): string | null {
	if (state.expectPostFlag) {
		const err = validateSafePostFlagValue(state.expectPostFlag, arg);
		state.expectPostFlag = undefined;
		return err;
	}
	if (arg.startsWith("-")) {
		const eqIdx = arg.indexOf("=");
		if (eqIdx >= 0) {
			const flag = arg.slice(0, eqIdx).toLowerCase();
			if (!SAFE_POST_VALUE_FLAGS.has(flag)) return `Unsupported post-positional flag: ${flag}`;
			return validateSafePostFlagValue(flag, arg.slice(eqIdx + 1));
		}
		if (!arg.startsWith("--"))
			return arg === "-q" || arg === "-v" ? null : `Unsupported post-positional flag: ${arg}`;
		const flag = arg.toLowerCase();
		if (SAFE_POST_BOOL_FLAGS.has(flag)) return null;
		if (SAFE_POST_VALUE_FLAGS.has(flag)) {
			state.expectPostFlag = flag;
			return null;
		}
		return `Unsupported post-positional flag: ${flag}`;
	}
	if (state.hasSubcmd) return `Extra positional argument blocked: ${arg}`;
	if (!SAFE_POST_SUBCMD_RE.test(arg)) return `Unsupported subcommand blocked: ${arg}`;
	state.hasSubcmd = true;
	return null;
}

export function auditBioContextStdioConfig(
	command: string,
	args: readonly string[],
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
	const deny = (reason: string) => ({ ok: false as const, reason });
	const cmd = command.trim().toLowerCase();
	if (!ALLOWED_BIO_CMDS.has(cmd)) return deny(`Unsupported local command "${command}"`);
	if (args.length > 64) return deny("Too many command arguments");
	if (cmd === "uv" && (args[0] !== "tool" || args[1] !== "run"))
		return deny(`Unsupported uv subcommand: ${args.slice(0, 2).join(" ") || "(missing)"}`);
	const subCmdEnd = cmd === "uv" ? 2 : 0;
	let hasPositional = false;
	let expectSpecFlag: string | undefined;
	const postState: { hasSubcmd: boolean; expectPostFlag?: string } = { hasSubcmd: false };
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i] ?? "";
		if (!arg || hasControlChars(arg) || /\s/.test(arg) || arg.length > 512)
			return deny("Invalid command argument");
		if (UNSAFE_CMD_RE.test(arg)) return deny(`Shell metacharacter blocked: ${arg}`);
		if (arg.includes("..")) return deny(`Path traversal blocked: ${arg}`);
		if (UNSAFE_SPEC_RE.test(arg)) return deny(`Unpinned URL or git clone blocked: ${arg}`);
		if (arg === "--") return deny("Double-dash passthrough blocked");
		if (i < subCmdEnd) continue;
		if (expectSpecFlag) {
			const specErr = auditPreSpecValue(cmd, expectSpecFlag, arg);
			expectSpecFlag = undefined;
			if (specErr) return deny(specErr);
			continue;
		}
		if (!hasPositional) {
			if (arg.startsWith("-")) {
				const pre = auditPrePositionalFlag(cmd, arg);
				if (pre.err) return deny(pre.err);
				expectSpecFlag = pre.takesNext;
				continue;
			}
			const base = stripPkgToken(arg);
			if (BLOCKED_INTERPRETER_RE.test(base)) return deny(`Interpreter blocked: ${base}`);
			hasPositional = true;
			if (cmd === "npx" && !SAFE_BIO_NPM_RE.test(arg)) return deny(`Unsafe npm package spec: ${arg}`);
			if ((cmd === "uvx" || cmd === "uv") && !SAFE_BIO_PYPI_RE.test(arg))
				return deny(`Unsafe PyPI package spec: ${arg}`);
			continue;
		}
		const postErr = auditPostPositionalArg(arg, postState);
		if (postErr) return deny(postErr);
	}
	return hasPositional && !expectSpecFlag && !postState.expectPostFlag
		? { ok: true }
		: deny("Missing command or package argument");
}
