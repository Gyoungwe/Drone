/**
 * Unified control-character guards covering C0 (U+0000–U+001F), DEL (U+007F),
 * and C1 (U+0080–U+009F) control characters.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character rejection
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character rejection
export const CONTROL_CHAR_ALLOW_TAB_NEWLINE_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character rejection
export const CONTROL_CHAR_OR_LINE_SEP_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u;

export interface HasControlCharOptions {
	/** Allow HT (`\t`), LF (`\n`), and CR (`\r`) while still rejecting all other C0/DEL/C1 controls. */
	readonly allowTabNewline?: boolean;
	/** Also reject Unicode line/paragraph separators U+2028 and U+2029. */
	readonly includeLineSeparators?: boolean;
}

export function hasControlChar(value: string, options?: HasControlCharOptions): boolean {
	if (options?.allowTabNewline) {
		if (CONTROL_CHAR_ALLOW_TAB_NEWLINE_RE.test(value)) return true;
		return Boolean(options.includeLineSeparators && /[\u2028\u2029]/u.test(value));
	}
	return options?.includeLineSeparators
		? CONTROL_CHAR_OR_LINE_SEP_RE.test(value)
		: CONTROL_CHAR_RE.test(value);
}
