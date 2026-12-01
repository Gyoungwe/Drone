/**
 * bash 命令链解析（引号感知）：切段、命令替换提取、包装执行剥壳、求值候选收集。
 * 供权限规则求值（pattern.ts）与项目级记忆匹配共用；纯函数可独立单测。
 */

/**
 * bash 命令链切段：引号感知扫描，&& || & | ; 与换行仅在引号外分隔，去空段。
 * 引号内不执行分隔符（`echo "a && rm -rf x"` 不误切）；`2>&1` 的 `>&`/`<&` 不算分隔。
 */
export function splitShellSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let quote: string | null = null;
	let escaped = false;
	// 上一个字符是引号外、未转义的 > 或 <：只有紧跟其后的 & 才是复制 fd（`\>&` 的 & 是后台分隔）
	let redirect = false;
	const push = () => {
		const trimmed = current.trim();
		if (trimmed.length > 0) segments.push(trimmed);
		current = "";
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		const afterRedirect = redirect;
		redirect = false;
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			current += ch;
			escaped = true;
			continue;
		}
		if (quote) {
			current += ch;
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			current += ch;
			quote = ch;
			continue;
		}
		if (ch === "&" || ch === "|") {
			// 重定向复制 fd（2>&1、<&0）不是命令分隔
			if (ch === "&" && afterRedirect) {
				current += ch;
				continue;
			}
			if (command[i + 1] === ch) i++;
			push();
			continue;
		}
		if (ch === ";" || ch === "\n" || ch === "\r") {
			push();
			continue;
		}
		current += ch;
		redirect = ch === ">" || ch === "<";
	}
	push();
	return segments;
}

/** `$(`/`<(` 之后与之配对的右括号下标（引号、转义感知）；未闭合返回 -1 */
function closingParen(text: string, start: number): number {
	let depth = 1;
	let quote: string | null = null;
	let escaped = false;
	for (let j = start; j < text.length; j++) {
		const c = text[j];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (c === "\\" && quote !== "'") {
			escaped = true;
			continue;
		}
		if (quote) {
			if (c === quote) quote = null;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			continue;
		}
		if (c === "(") depth++;
		if (c === ")" && --depth === 0) return j;
	}
	return -1;
}

/** 只有变量名的 `${NAME}`：里面没有引号或替换，双引号内也不会改变切段 */
const PLAIN_PARAMETER = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}/;

/**
 * 切段器没有建模的引号上下文：`$'…'`（ANSI-C 引号里 `\'` 不结束引号），以及双引号内的
 * `$( )`、反引号与 `${ }`（bash 在里面重新开始引号，切段器仍按双引号算，`; evil ;` 会被当成引号内文本）。
 */
function unmodelledQuoting(text: string, i: number, quote: string | null): boolean {
	const ch = text[i];
	const next = text[i + 1];
	if (quote === null) return ch === "$" && next === "'";
	if (ch === "`") return true;
	return ch === "$" && (next === "(" || (next === "{" && !PLAIN_PARAMETER.test(text.slice(i))));
}

/**
 * 顶层替换扫描：found = 替换内容；complete = 引号与替换全部闭合，且没有切段器无法建模的引号
 * 上下文（见 unmodelledQuoting）——否则命令切不开。found 不受后者影响（规则求值照常提取）。
 */
function scanSubstitutions(text: string): { found: string[]; complete: boolean } {
	const found: string[] = [];
	let quote: string | null = null;
	let escaped = false;
	let modelled = true;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escaped = true;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") quote = null;
			continue;
		}
		if (unmodelledQuoting(text, i, quote)) modelled = false;
		if (ch === "'" && quote === null) {
			quote = "'";
			continue;
		}
		if (ch === '"') {
			quote = quote === '"' ? null : '"';
			continue;
		}
		if (ch === "`") {
			const end = text.indexOf("`", i + 1);
			if (end < 0) return { found, complete: false };
			found.push(text.slice(i + 1, end));
			i = end;
			continue;
		}
		// 进程替换 <( ) / >( ) 与 $( ) 一样会执行，但只在引号外生效
		const opens = ch === "$" || (quote === null && (ch === "<" || ch === ">"));
		if (opens && text[i + 1] === "(") {
			const end = closingParen(text, i + 2);
			if (end < 0) return { found, complete: false };
			found.push(text.slice(i + 2, end));
			i = end;
		}
	}
	return { found, complete: modelled && quote === null };
}

/**
 * 提取顶层命令替换内容（$( )、反引号与引号外的进程替换 <( ) >( )；单引号内不执行故跳过）。
 * 双引号内的 $( ) 与反引号仍执行，照常提取。嵌套由 collectBashCandidates 递归处理。
 */
export function extractSubstitutions(text: string): string[] {
	return scanSubstitutions(text).found;
}

const WRAPPER_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh", "fish"]);

/** 去外层配对引号；有尾随内容时截取引号内部分（`'cmd' extra` → `cmd`） */
function extractQuoted(text: string): string {
	const q = text[0];
	if (q !== "'" && q !== '"') return text;
	const end = text.indexOf(q, 1);
	return end > 0 ? text.slice(1, end) : text.slice(1);
}

/**
 * 提取包装执行的真实命令：`sh|bash|... -c <cmd>`（含 -lc 等合并 flag）与 `eval <cmd>`。
 * 无法提取返回 null。xargs / find -exec / python -c 等其余包装不在覆盖范围（模式方案天花板）。
 */
export function extractShellExecArg(segment: string): string | null {
	const tokens = segment.trim().split(/\s+/);
	if (tokens[0] === "eval" && tokens.length > 1) {
		return extractQuoted(tokens.slice(1).join(" ").trim());
	}
	if (!WRAPPER_SHELLS.has(tokens[0] ?? "")) return null;
	let i = 1;
	while (i < tokens.length) {
		const flag = tokens[i];
		if (!flag || !/^-[a-zA-Z]+$/.test(flag)) break;
		if (flag.includes("c")) {
			const rest = tokens
				.slice(i + 1)
				.join(" ")
				.trim();
			return rest.length > 0 ? extractQuoted(rest) : null;
		}
		i++;
	}
	return null;
}

/**
 * 收集 bash 求值候选：整串（兼容 "curl * | sh*" 整串模式）+ 各段 +
 * 命令替换内容与 -c/eval 包装参数（递归，嵌套替换/包装逐层剥开）。
 */
export function collectBashCandidates(command: string): string[] {
	const candidates = new Set<string>();
	const visited = new Set<string>();
	const walk = (text: string) => {
		if (visited.has(text)) return;
		visited.add(text);
		candidates.add(text);
		for (const segment of splitShellSegments(text)) {
			candidates.add(segment);
			const execArg = extractShellExecArg(segment);
			if (execArg) {
				candidates.add(execArg);
				walk(execArg);
			}
		}
		for (const sub of extractSubstitutions(text)) {
			candidates.add(sub);
			walk(sub);
		}
	};
	walk(command);
	return [...candidates];
}

/** 逐段判定的嵌套上限（命令替换 / -c、eval 包装每剥一层 +1）；超过视为切不开 */
const MAX_NESTING = 16;

/**
 * 收集每个会执行的命令段：各层切段，命令替换与 -c/eval 包装的内容逐层再切。
 * 与 collectBashCandidates 不同，不含多段整串——整串命中某个前缀不代表其中每段都被允许。
 * 切不开（引号或替换未闭合、嵌套过深、没有任何段）返回 null，调用方按询问处理。
 */
export function collectBashSegments(command: string): string[] | null {
	const segments = new Set<string>();
	const visited = new Set<string>();
	// 任一层失败立即逐层返回 false，所以重复访问直接视为已通过
	const walk = (text: string, depth: number): boolean => {
		if (visited.has(text)) return true;
		visited.add(text);
		const scan = scanSubstitutions(text);
		if (depth > MAX_NESTING || !scan.complete) return false;
		for (const segment of splitShellSegments(text)) {
			segments.add(segment);
			const execArg = extractShellExecArg(segment);
			if (execArg !== null && !walk(execArg, depth + 1)) return false;
		}
		return scan.found.every((sub) => walk(sub, depth + 1));
	};
	return walk(command, 0) && segments.size > 0 ? [...segments] : null;
}
