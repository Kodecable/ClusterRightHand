/**
 * Text that cannot round-trip through the conversation store: U+0000 and lone UTF-16 surrogates.
 *
 * PostgreSQL text can hold neither, and the durable store's searchable-text column decodes a message's JSON
 * back to text, so one such character fails the whole commit; a failed commit fails the durable Session and
 * with it every conversation the agent runtime holds (doc/design/data-model.md "Conversation content search").
 * The model should not see them either, so text that enters a message or leaves a tool replaces them with
 * U+FFFD, which is what a decoder does with an unrepresentable byte.
 *
 * A surrogate pair is one valid character (an emoji, for example) and is left alone.
 */
export function replaceInvalidText(text: string): string {
	// The character is written out rather than escaped in a regular expression literal, which the lint rules
	// reject as a control character.
	return text
		.replaceAll(String.fromCharCode(0), "\uFFFD")
		.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

/** The longest prefix of `text` that fits `maxBytes` UTF-8 bytes, cut at a character boundary. */
export function cutUtf8(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	return Buffer.from(text, "utf8")
		.subarray(0, maxBytes)
		.toString("utf8")
		.replace(/\uFFFD$/, "");
}

/** The longest suffix of `text` that fits `maxBytes` UTF-8 bytes, cut at a character boundary. */
export function tailUtf8(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	return Buffer.from(text, "utf8")
		.subarray(-maxBytes)
		.toString("utf8")
		.replace(/^\uFFFD/, "");
}

/**
 * The number of insertions, deletions and substitutions that turn one string into the other (Levenshtein). Used
 * where a name has to be matched against the names a schema or a search index knows.
 */
export function editDistance(left: string, right: string): number {
	const rows = left.length + 1;
	const columns = right.length + 1;
	const previous = Array.from({ length: columns }, (_, index) => index);
	for (let row = 1; row < rows; row += 1) {
		let diagonal = previous[0] as number;
		previous[0] = row;
		for (let column = 1; column < columns; column += 1) {
			const above = previous[column] as number;
			previous[column] = Math.min(
				(previous[column] as number) + 1,
				(previous[column - 1] as number) + 1,
				diagonal + (left[row - 1] === right[column - 1] ? 0 : 1),
			);
			diagonal = above;
		}
	}
	return previous[columns - 1] as number;
}
