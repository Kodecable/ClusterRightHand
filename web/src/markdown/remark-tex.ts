import { mathFromMarkdown } from "mdast-util-math";
import { math } from "micromark-extension-math";
import { codes } from "micromark-util-symbol";
import type { Code, Construct, Extension, Previous, State } from "micromark-util-types";
import type { Plugin } from "unified";

function lineEnding(code: Code): boolean {
	return code === codes.lineFeed || code === codes.carriageReturnLineFeed || code === codes.carriageReturn;
}

function tab(code: Code): boolean {
	return code === codes.horizontalTab || code === codes.virtualSpace;
}

function whitespace(code: Code): boolean {
	return code === codes.space || tab(code) || lineEnding(code);
}

function blocksDelimiter(code: Code): boolean {
	return (
		code !== null &&
		((code >= codes.digit0 && code <= codes.digit9) ||
			(code >= codes.uppercaseA && code <= codes.uppercaseZ) ||
			(code >= codes.lowercaseA && code <= codes.lowercaseZ) ||
			code === codes.graveAccent ||
			code === codes.backslash)
	);
}

const lineEndingEscape: Construct = {
	partial: true,
	tokenize(effects, ok, nok) {
		return (code) => {
			effects.enter("hardBreakEscape");
			effects.consume(code);
			effects.exit("hardBreakEscape");
			return (next) => (lineEnding(next) ? ok(next) : nok(next));
		};
	},
};

const canOpenSingleDollar: Previous = function (code) {
	return !blocksDelimiter(code) && (code !== codes.dollarSign || this.events.at(-1)?.[1].type === "characterEscape");
};

function singleDollar(streamEnd: number | undefined): Construct {
	return {
		previous: canOpenSingleDollar,
		tokenize(effects, ok, nok) {
			const context = this;
			// Micromark tries all constructs at a break opened by any one of them.
			if (!canOpenSingleDollar.call(context, context.previous)) return nok;

			let previous: Code = null;
			let trailingSpaces = 0;
			let trailingTab = false;
			let oddBackslashes = false;

			return (code) => {
				effects.enter("mathText");
				effects.enter("mathTextSequence");
				effects.consume(code);
				effects.exit("mathTextSequence");
				return startBody;
			};

			function startBody(code: Code): State | undefined {
				if (code === null || code === codes.dollarSign || whitespace(code)) return nok(code);
				effects.enter("mathTextData");
				return body(code);
			}

			function body(code: Code): State | undefined {
				if (code === null || (lineEnding(code) && (oddBackslashes || (trailingSpaces >= 2 && !trailingTab)))) {
					return nok(code);
				}
				if (code === codes.dollarSign && !oddBackslashes) {
					if (whitespace(previous)) return nok(code);
					effects.exit("mathTextData");
					effects.enter("mathTextSequence");
					effects.consume(code);
					effects.exit("mathTextSequence");
					effects.exit("mathText");
					return afterClose;
				}
				oddBackslashes = code === codes.backslash && !oddBackslashes;
				if (whitespace(code) && !lineEnding(code)) {
					if (code === codes.space) trailingSpaces += 1;
					if (tab(code)) trailingTab = true;
				} else {
					trailingSpaces = 0;
					trailingTab = false;
				}
				previous = code;
				effects.consume(code);
				return body;
			}

			function afterClose(code: Code): State | undefined {
				// At the tail of a stream the next character could still rule this out as a closer.
				if (code === null && context.now().offset === streamEnd) return nok(code);
				if (code === codes.backslash) return effects.check(lineEndingEscape, ok, nok)(code);
				return code === codes.dollarSign || blocksDelimiter(code) ? nok(code) : ok(code);
			}
		},
	};
}

const doubleDollar: Construct = {
	partial: true,
	tokenize(effects, ok, nok) {
		return (code) => {
			effects.enter("mathTextSequence");
			effects.consume(code);
			return second;
		};

		function second(code: Code): State | undefined {
			if (code !== codes.dollarSign) return nok(code);
			effects.consume(code);
			effects.exit("mathTextSequence");
			return (next) => (next === codes.dollarSign ? nok(next) : ok(next));
		}
	},
};

function requireDoubleDollar(construct: Construct): Construct {
	return {
		...construct,
		tokenize(effects, ok, nok) {
			if (construct.previous && !construct.previous.call(this, this.previous)) return nok;
			return effects.check(doubleDollar, construct.tokenize.call(this, effects, ok, nok), nok);
		},
	};
}

export const remarkTex: Plugin<[{ streamEnd?: number }?]> = function ({ streamEnd } = {}) {
	const syntax = math({ singleDollarTextMath: false });
	// These are remark-parse's extension lists on the shared unified processor.
	type MdastExtension = ReturnType<typeof mathFromMarkdown>;
	const data = this.data() as {
		micromarkExtensions?: Extension[];
		fromMarkdownExtensions?: (MdastExtension | MdastExtension[])[];
	};
	data.micromarkExtensions ??= [];
	data.fromMarkdownExtensions ??= [];
	// Keep upstream double-dollar tokenization and its math AST, after guarding the opener length.
	data.micromarkExtensions.push({
		flow: { [codes.dollarSign]: [syntax.flow?.[codes.dollarSign] ?? []].flat().map(requireDoubleDollar) },
		text: {
			[codes.dollarSign]: [
				...[syntax.text?.[codes.dollarSign] ?? []].flat().map(requireDoubleDollar),
				singleDollar(streamEnd),
			],
		},
	});
	data.fromMarkdownExtensions.push(mathFromMarkdown());
};
