import { truncateUtf8Bytes } from "./output.ts";

const MAX_PAGE_BYTES = 32 * 1024;

/** Slice original text offsets, retaining every selected line's original terminator. */
export function sliceOutputLines(text: string, startLine = 1, lineCount = 200): {
	text: string; startLine: number; lineCount: number; totalLines: number;
} {
	if (!Number.isSafeInteger(startLine) || startLine < 1) {
		throw new RangeError("startLine must be a positive safe integer");
	}
	if (!Number.isSafeInteger(lineCount) || lineCount < 1 || lineCount > 1000) {
		throw new RangeError("lineCount must be an integer from 1 to 1000");
	}
	// Count every line for pagination, retaining only this page's two offsets.
	let totalLines = 1;
	let from = 0;
	let to = text.length;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code !== 10 && code !== 13) continue;
		if (code === 13 && text.charCodeAt(i + 1) === 10) i++;
		totalLines++;
		if (totalLines === startLine) from = i + 1;
		if (totalLines - startLine === lineCount) to = i + 1;
	}
	if (startLine > totalLines) return { text: "", startLine, lineCount: 0, totalLines };
	const count = Math.min(lineCount, totalLines - startLine + 1);
	return { text: text.slice(from, to), startLine, lineCount: count, totalLines };
}

function splitsPair(text: string, offset: number): boolean {
	const before = text.charCodeAt(offset - 1);
	const after = text.charCodeAt(offset);
	return (before === 13 && after === 10)
		|| (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}

/**
 * Return at most 32 KiB of UTF-8 text from the line window selected by sliceOutputLines.
 * Line metadata describes that entire window, not this fragment. startChar is a
 * zero-based UTF-16 offset in the window, including original line terminators.
 * Offsets must be safe integers from zero through the window length and cannot
 * split a surrogate pair or CRLF; invalid offsets throw RangeError. An offset
 * at the end returns empty text. nextChar is present only when this window has
 * more text; reuse the same startLine and lineCount to continue without loss.
 *
 * @example
 * const first = sliceOutputPage(text, 4, 2);
 * if (first.nextChar !== undefined) sliceOutputPage(text, 4, 2, first.nextChar);
 */
export function sliceOutputPage(
	text: string, startLine = 1, lineCount = 200, startChar = 0,
): ReturnType<typeof sliceOutputLines> & { nextChar?: number } {
	const window = sliceOutputLines(text, startLine, lineCount);
	if (!Number.isSafeInteger(startChar) || startChar < 0 || startChar > window.text.length || splitsPair(window.text, startChar)) {
		throw new RangeError("startChar must be a safe UTF-16 boundary in the selected line window");
	}

	// UTF-8 takes at least one byte per UTF-16 code unit, so size only a bounded candidate.
	const candidate = window.text.slice(startChar, startChar + MAX_PAGE_BYTES);
	let end = startChar + truncateUtf8Bytes(candidate, MAX_PAGE_BYTES).length;
	if (splitsPair(window.text, end)) end--;
	const page = { ...window, text: window.text.slice(startChar, end) };
	return end < window.text.length ? { ...page, nextChar: end } : page;
}
