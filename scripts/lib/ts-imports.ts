/**
 * Shared lexical helpers for the plain-Node TypeScript import checkers (`check-module-cycles.ts`
 * and `check-web-layers.ts`), with no external dependencies.
 */

/** Blank out comments while keeping string literals (including import specifiers) and line numbers intact. */
export function blankComments(source: string): string {
	const out: string[] = [];
	let i = 0;
	while (i < source.length) {
		const ch = source.charAt(i);
		if (ch === "/" && source.charAt(i + 1) === "/") {
			while (i < source.length && source.charAt(i) !== "\n") {
				out.push(" ");
				i += 1;
			}
			continue;
		}
		if (ch === "/" && source.charAt(i + 1) === "*") {
			out.push(" ", " ");
			i += 2;
			while (i < source.length && !(source[i] === "*" && source.charAt(i + 1) === "/")) {
				out.push(source.charAt(i) === "\n" ? "\n" : " ");
				i += 1;
			}
			if (i < source.length) {
				out.push(" ", " ");
				i += 2;
			}
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			const quote = ch;
			out.push(ch);
			i += 1;
			while (i < source.length) {
				const c = source.charAt(i);
				out.push(c);
				i += 1;
				if (c === "\\" && i < source.length) {
					out.push(source.charAt(i));
					i += 1;
				} else if (c === quote) {
					break;
				} else if (quote === "`" && c === "$" && source.charAt(i) === "{") {
					out.push(source.charAt(i));
					i += 1;
					let depth = 1;
					while (i < source.length && depth > 0) {
						const d = source.charAt(i);
						out.push(d);
						i += 1;
						if (d === "{") depth += 1;
						else if (d === "}") depth -= 1;
					}
				}
			}
			continue;
		}
		out.push(ch);
		i += 1;
	}
	return out.join("");
}

/** The net `{`, `(`, `[` depth of one line, ignoring string contents. */
export function bracketDepth(line: string): number {
	let depth = 0;
	let quote: string | undefined;
	for (let i = 0; i < line.length; i += 1) {
		const ch = line.charAt(i);
		if (quote !== undefined) {
			if (ch === "\\") i += 1;
			else if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") quote = ch;
		else if (ch === "{" || ch === "(" || ch === "[") depth += 1;
		else if (ch === "}" || ch === ")" || ch === "]") depth -= 1;
	}
	return depth;
}
