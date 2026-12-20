import assert from "node:assert/strict";
import { test } from "node:test";
import { sliceOutputLines, sliceOutputPage } from "../src/output-recovery.ts";

test("output recovery preserves LF, CRLF, CR, mixed delimiters and Unicode exactly", () => {
	for (const text of ["a\nb\n", "a\r\nb\r\n", "a\rb\r", "a\r\nb\nc\rd", "雪\r\n🦋\n", "single line", ""]) {
		assert.equal(sliceOutputLines(text).text, text);
	}
});

test("adjacent recovery pages concatenate to the byte-identical original", () => {
	const text = "first\r\nsecond\nthird\rfourth\r\n";
	assert.equal(sliceOutputLines(text, 1, 1).text, "first\r\n");
	assert.equal(sliceOutputLines(text, 2, 2).text, "second\nthird\r");
	const pages = [sliceOutputLines(text, 1, 2), sliceOutputLines(text, 3, 2), sliceOutputLines(text, 5, 2)];
	assert.deepEqual(Buffer.from(pages.map((page) => page.text).join("")), Buffer.from(text));
	assert.equal(pages[0].totalLines, 5);
});

test("recovery counts the complete tail while returning only the requested mixed-ending page", () => {
	const text = "a\n\r\nb\r".repeat(40_000);
	assert.deepEqual(sliceOutputLines(text, 60_002, 2), {
		text: "\r\nb\r", startLine: 60_002, lineCount: 2, totalLines: 120_001,
	});
	assert.deepEqual(sliceOutputLines(text, 120_001, 2), {
		text: "", startLine: 120_001, lineCount: 1, totalLines: 120_001,
	});
});

test("recovery beyond EOF is empty rather than silently repeating the last line", () => {
	assert.deepEqual(sliceOutputLines("first\nlast", 8, 4), {
		text: "", startLine: 8, lineCount: 0, totalLines: 2,
	});
});

test("line recovery validates its own bounds independently of the tool schema", () => {
	for (const invalid of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
		assert.throws(() => sliceOutputLines("a", invalid, 1), RangeError);
		assert.throws(() => sliceOutputLines("a", 1, invalid), RangeError);
	}
	assert.throws(() => sliceOutputLines("a", 1, 1001), RangeError);
	assert.equal(sliceOutputLines("x\n".repeat(1500), 1, 1000).lineCount, 1000);
});

test("byte-bounded pages exactly reconstruct a selected window with a huge Unicode line", () => {
	const selected = "é".repeat(12_000) + "雪".repeat(5_000) + "🦋".repeat(10_000) + "\r\nend\r";
	const text = "before\n" + selected + "after";
	const pieces: string[] = [];
	let offset = 0;
	for (;;) {
		const page = sliceOutputPage(text, 2, 2, offset);
		assert.equal(page.startLine, 2);
		assert.equal(page.lineCount, 2);
		assert.equal(page.totalLines, 4);
		assert.ok(Buffer.byteLength(page.text, "utf8") <= 32 * 1024);
		assert.ok(page.text.length > 0);
		pieces.push(page.text);
		offset += page.text.length;
		if (page.nextChar === undefined) break;
		assert.equal(page.nextChar, offset);
	}
	assert.ok(pieces.length >= 3);
	assert.equal(pieces.join(""), selected);
});

test("byte limits back up before CRLF or a surrogate pair and keep both characters for continuation", () => {
	for (const [prefix, tail] of [["a".repeat(32_767), "\r\n"], ["a".repeat(32_765), "🦋\n"]]) {
		const text = prefix + tail + "outside the selected line";
		assert.deepEqual(sliceOutputPage(text, 1, 1), {
			text: prefix, startLine: 1, lineCount: 1, totalLines: 2, nextChar: prefix.length,
		});
		assert.deepEqual(sliceOutputPage(text, 1, 1, prefix.length), {
			text: tail, startLine: 1, lineCount: 1, totalLines: 2,
		});
	}
});

test("a complete page at exactly 32 KiB has no continuation outside its line window", () => {
	const selected = "é".repeat(16_383) + "\r\n";
	const text = selected + "next";
	assert.deepEqual(sliceOutputPage(text, 1, 1), sliceOutputLines(text, 1, 1));
	assert.deepEqual(sliceOutputPage(text, 3, 1), sliceOutputLines(text, 3, 1));
	assert.deepEqual(sliceOutputPage(""), sliceOutputLines(""));
});

test("byte-bounded recovery rejects invalid UTF-16 offsets relative to the selected window", () => {
	const text = "before\n🦋\r\nafter";
	for (const offset of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 1, 3, 5]) {
		assert.throws(() => sliceOutputPage(text, 2, 1, offset), RangeError);
	}
	assert.throws(() => sliceOutputPage(text, 4, 1, 1), RangeError);
	assert.deepEqual(sliceOutputPage(text, 2, 1, 2), {
		text: "\r\n", startLine: 2, lineCount: 1, totalLines: 3,
	});
	assert.deepEqual(sliceOutputPage(text, 2, 1, 4), {
		text: "", startLine: 2, lineCount: 1, totalLines: 3,
	});
});
