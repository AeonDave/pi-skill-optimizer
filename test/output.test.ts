import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildExtractPrompt,
	commandProgram,
	decodeColumnarJson,
	isExcludedCommand,
	isRtkSource,
	isKnownReducedOutput,
	matchesOutputTool,
	protectedEvidenceLines,
	reduceOutput,
	reduceJsonArrayColumnar,
	shouldReduceToolResult,
	truncateUtf8Bytes,
	utf8ByteLength,
	validateExtractedOutput,
} from "../src/output.ts";

test("small output is returned unchanged", () => {
	const text = "line1\nline2\nline3";
	const result = reduceOutput(text, { maxLines: 200, maxBytes: 16_000 });
	assert.equal(result.reduced, false);
	assert.equal(result.text, text);
});

test("large output keeps head, tail, and counted middle omission", () => {
	const lines = Array.from({ length: 500 }, (_, i) => `ok line ${i}`);
	const result = reduceOutput(lines.join("\n"), { maxLines: 100, headLines: 10, tailLines: 10 });
	assert.equal(result.reduced, true);
	assert.ok(result.toLines < result.fromLines);
	assert.ok(result.text.includes("ok line 0"));
	assert.ok(result.text.includes("ok line 499"));
	assert.match(result.text, /\(\d+ lines omitted\)/);
});

test("protected evidence and bounded context survive in the middle", () => {
	const lines = Array.from({ length: 400 }, (_, i) => `step ${i} ok`);
	lines[199] = "setup for failure";
	lines[200] = "ERROR: boom in module X";
	lines[250] = "Warning: deprecated API Y";
	lines[300] = "  at fn (file.ts:10:5)";
	const result = reduceOutput(lines.join("\n"), { maxLines: 50, headLines: 5, tailLines: 5 });
	assert.equal(result.reduced, true);
	assert.ok(result.text.includes("setup for failure"));
	assert.ok(result.text.includes("ERROR: boom in module X"));
	assert.ok(result.text.includes("Warning: deprecated API Y"));
	assert.ok(result.text.includes("at fn (file.ts:10:5)"));
	assert.ok(!result.text.includes("step 150 ok"));
});

test("dollar-separated identifiers are one diagnostic candidate even in large generated output", () => {
	const identifier = "A$".repeat(32_000);
	const diagnostic = "Package$ParserException: malformed input";
	assert.deepEqual(protectedEvidenceLines(`${identifier}\n${diagnostic}`), [diagnostic]);
});

test("giant ordinary line is capped in UTF-8 bytes", () => {
	const giant = "🙂漢e\u0301".repeat(10_000);
	const result = reduceOutput(`head\n${giant}\nERROR: tail`, {
		maxLines: 1,
		maxBytes: 100,
		maxLineBytes: 100,
		headLines: 3,
		tailLines: 0,
	});
	assert.equal(result.reduced, true);
	const line = result.text.split("\n")[1];
	assert.ok(utf8ByteLength(line) <= 100);
	assert.match(line, /\+\d+ bytes/);
	assert.ok(result.text.includes("ERROR: tail"));
});

test("UTF-8 truncation does not split emoji, CJK, or combining code points", () => {
	const hasUnpairedSurrogate = (value: string): boolean => {
		for (let i = 0; i < value.length; i++) {
			const unit = value.charCodeAt(i);
			if (unit >= 0xd800 && unit <= 0xdbff) {
				const next = value.charCodeAt(i + 1);
				if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
				i++;
			} else if (unit >= 0xdc00 && unit <= 0xdfff) {
				return true;
			}
		}
		return false;
	};
	assert.equal(truncateUtf8Bytes("🙂🙂", 5), "🙂");
	assert.equal(truncateUtf8Bytes("漢漢漢", 7), "漢漢");
	assert.equal(truncateUtf8Bytes("e\u0301x", 3), "e\u0301");
	assert.equal(utf8ByteLength(truncateUtf8Bytes("🙂漢e\u0301", 8)), 8);
	const truncated = truncateUtf8Bytes("🙂🙂", 5);
	assert.equal(hasUnpairedSurrogate(truncated), false);
	assert.equal(Buffer.from(truncated, "utf8").toString("utf8"), truncated);
});

test("thresholds and result metrics use UTF-8 bytes", () => {
	const text = "🙂".repeat(100);
	const result = reduceOutput(text, {
		maxLines: 100,
		maxBytes: 399,
		maxLineBytes: 32,
		minSavingsBytes: 0,
		minSavingsRatio: 0,
	});
	assert.equal(result.reduced, true);
	assert.equal(result.fromBytes, 400);
	assert.equal(result.toBytes, utf8ByteLength(result.text));
	assert.ok(result.toBytes <= 32);
});

test("CRLF input is handled cross-platform", () => {
	const lines = Array.from({ length: 300 }, (_, i) => `row ${i}`);
	const result = reduceOutput(lines.join("\r\n"), { maxLines: 50, headLines: 5, tailLines: 5 });
	assert.equal(result.reduced, true);
	assert.ok(result.text.includes("row 0"));
	assert.ok(result.text.includes("row 299"));
});

test("reduction is a no-op when protected evidence prevents material savings", () => {
	const text = "ERROR a\nERROR b\nERROR c";
	const result = reduceOutput(text, { maxLines: 1, maxBytes: 1, headLines: 0, tailLines: 0 });
	assert.equal(result.reduced, false);
	assert.equal(result.text, text);
});

test("minimum benefit is configurable and deterministic", () => {
	const text = Array.from({ length: 40 }, (_, i) => `line-${i}`).join("\n");
	const options = { maxLines: 1, headLines: 19, tailLines: 19, minSavingsBytes: 100, minSavingsRatio: 0 };
	const first = reduceOutput(text, options);
	const second = reduceOutput(text, options);
	assert.equal(first.reduced, false);
	assert.deepEqual(first, second);
});

test("isRtkSource detects RTK extension metadata without substring false positives", () => {
	assert.equal(isRtkSource("rtk", "C:/Users/x/.pi/agent/extensions/pi-rtk-optimizer/index.ts", ""), true);
	assert.equal(isRtkSource("", "", "npm:pi-rtk-optimizer"), true);
	assert.equal(isRtkSource("rtk", "", ""), true);
	assert.equal(isRtkSource("skill-optimizer", "/x/pi-skill-optimizer/index.ts", ""), false);
	assert.equal(isRtkSource("network", "", ""), false);
	assert.equal(isRtkSource("portkey", "/plugins/portkey/index.ts", "npm:portkey"), false);
});

test("commandProgram resolves env assignments, wrappers, paths, and exe suffixes", () => {
	assert.equal(commandProgram("cat big.txt"), "cat");
	assert.equal(commandProgram("  FOO=1 BAR=2 ls -la /tmp"), "ls");
	assert.equal(commandProgram("sudo find / -name x"), "find");
	assert.equal(commandProgram("/usr/bin/head -n 5 f"), "head");
	assert.equal(commandProgram("C:\\\\Windows\\\\System32\\\\tree.exe"), "tree");
	assert.equal(commandProgram("npm test"), "npm");
});

test("isExcludedCommand matches configured dump programs", () => {
	const exclude = ["cat", "ls", "head", "tail", "tree", "find"];
	assert.equal(isExcludedCommand("cat config.txt", exclude), true);
	assert.equal(isExcludedCommand("FOO=1 ls -la", exclude), true);
	assert.equal(isExcludedCommand("grep -rn token src/", exclude), false);
	assert.equal(isExcludedCommand("npm test", exclude), false);
	assert.equal(isExcludedCommand("cat x", []), false);
	assert.equal(isExcludedCommand('env LANG="en US" /bin/cat a', exclude), true);
	assert.equal(isExcludedCommand("sudo -u nobody -- ls", exclude), true);
	assert.equal(isExcludedCommand('& "C:\\Program Files\\Tree.exe" /a', exclude), true);
	assert.equal(isExcludedCommand("printf '%s' cat", exclude), false);
});

test("standalone typed diagnostics and deprecations survive smart and model selection", () => {
	const diagnostics = [
		"TypeError: invalid value",
		"IndexError: list index out of range",
		"System.InvalidOperationException: state",
		"(node:1234) [DEP1234] DeprecationWarning: older API",
		"old endpoint is deprecated",
	];
	const original = ["head", "quiet\n".repeat(200), ...diagnostics, "quiet\n".repeat(200), "tail"].join("\n");
	assert.deepEqual(protectedEvidenceLines(original), diagnostics);
	const selected = validateExtractedOutput(original, "head\ntail");
	assert.equal(selected.rejectionReason, "missing-protected-evidence");
	assert.deepEqual(protectedEvidenceLines(selected.text), diagnostics);
});

test("project evidence patterns are honored by extraction as well as deterministic reduction", () => {
	const original = `first\n${"ordinary\n".repeat(400)}DECISION 29\n${"ordinary\n".repeat(400)}last`;
	const result = validateExtractedOutput(original, "first\nlast", { smartOptions: { patterns: [/^DECISION \d+$/g] } });
	assert.equal(result.rejectionReason, "missing-protected-evidence");
	assert.match(result.text, /^DECISION 29$/m);
});

test("protected evidence covers diagnostics and constraints without ordinary lines", () => {
	const text = [
		"ordinary result",
		"ERROR: boom",
		"Expected: 4",
		"src/check.ts:12:7 type mismatch",
		"Requirement: keep identifiers stable",
		"another normal row",
	].join("\n");
	const evidence = protectedEvidenceLines(text);
	assert.deepEqual(evidence, [
		"ERROR: boom",
		"Expected: 4",
		"src/check.ts:12:7 type mismatch",
		"Requirement: keep identifiers stable",
	]);
});

test("buildExtractPrompt is byte-safe, keeps head and tail, and forbids prose", () => {
	const output = `HEAD-${"🙂".repeat(10_000)}-TAIL`;
	const { system, user } = buildExtractPrompt("find the failing test", "npm test", output, 1_000);
	assert.match(system, /select/i);
	assert.match(system, /no prose/i);
	assert.ok(user.includes("find the failing test"));
	assert.ok(user.includes("npm test"));
	const clipped = user.split("COMMAND OUTPUT:\n")[1];
	assert.ok(utf8ByteLength(clipped) <= 1_000);
	assert.ok(clipped.startsWith("HEAD-"));
	assert.ok(clipped.endsWith("-TAIL"));
	assert.ok(clipped.includes("middle truncated for extraction"));
});

function extractionFixture(): string {
	const lines = Array.from({ length: 300 }, (_, i) => `row ${i}`);
	lines[150] = "ERROR: exact failure";
	lines[151] = "src/run.ts:44:9";
	return lines.join("\n");
}

test("valid model extraction is accepted only as verbatim lines with all evidence", () => {
	const original = extractionFixture();
	const extracted = "row 0\nERROR: exact failure\nsrc/run.ts:44:9\nrow 299";
	const result = validateExtractedOutput(original, extracted, { minSavingsBytes: 1, minSavingsRatio: 0 });
	assert.equal(result.strategy, "extract");
	assert.equal(result.text, extracted);
	assert.equal(result.fromBytes, utf8ByteLength(original));
	assert.equal(result.toBytes, utf8ByteLength(extracted));
});

test("verbatim lines reordered by the model are rejected", () => {
	const original = extractionFixture();
	const extracted = "row 299\nERROR: exact failure\nsrc/run.ts:44:9\nrow 0";
	const result = validateExtractedOutput(original, extracted, {
		minSavingsBytes: 1,
		minSavingsRatio: 0,
		smartOptions: { maxLines: 20, headLines: 3, tailLines: 3 },
	});
	assert.equal(result.strategy, "smart");
	assert.equal(result.rejectionReason, "out-of-order-line");
	assert.ok(result.text.includes("ERROR: exact failure"));
});

test("hallucinated extraction is rejected and cannot leak into smart fallback", () => {
	const original = extractionFixture();
	const result = validateExtractedOutput(original, "row 0\nINVENTED VALUE", {
		minSavingsBytes: 1,
		minSavingsRatio: 0,
		smartOptions: { maxLines: 20, headLines: 3, tailLines: 3 },
	});
	assert.equal(result.strategy, "smart");
	assert.equal(result.rejectionReason, "non-verbatim-line");
	assert.ok(!result.text.includes("INVENTED VALUE"));
	assert.ok(result.text.includes("ERROR: exact failure"));
});

test("extraction missing errors or diagnostics falls back to evidence-safe smart", () => {
	const original = extractionFixture();
	const result = validateExtractedOutput(original, "row 0\nrow 299", {
		minSavingsBytes: 1,
		minSavingsRatio: 0,
		smartOptions: { maxLines: 20, headLines: 3, tailLines: 3 },
	});
	assert.equal(result.strategy, "smart");
	assert.equal(result.rejectionReason, "missing-protected-evidence");
	assert.ok(result.text.includes("ERROR: exact failure"));
	assert.ok(result.text.includes("src/run.ts:44:9"));
});

test("extraction below minimum benefit falls back to the unchanged original", () => {
	const original = "alpha\nbeta\ngamma";
	const result = validateExtractedOutput(original, "alpha\nbeta", {
		minSavingsBytes: 100,
		minSavingsRatio: 0,
		smartOptions: { maxLines: 100, maxBytes: 10_000 },
	});
	assert.equal(result.strategy, "original");
	assert.equal(result.rejectionReason, "insufficient-benefit");
	assert.equal(result.text, original);
});

test("smart and extraction validation are deterministic", () => {
	const original = extractionFixture();
	const options = {
		minSavingsBytes: 1,
		minSavingsRatio: 0,
		smartOptions: { maxLines: 20, headLines: 3, tailLines: 3 },
	};
	assert.deepEqual(
		validateExtractedOutput(original, "row 0\nnot in source", options),
		validateExtractedOutput(original, "row 0\nnot in source", options),
	);
});

test("homogeneous JSON object arrays round-trip through a smaller columnar representation", () => {
	const rows = Array.from({ length: 200 }, (_, index) => ({
		id: index,
		status: "ok",
		value: index % 7,
		meta: { active: true },
	}));
	const original = JSON.stringify(rows, null, 2);
	const result = reduceJsonArrayColumnar(original, { minSavingsBytes: 1, minSavingsRatio: 0 });
	assert.equal(result.strategy, "columnar-json");
	assert.equal(result.reduced, true);
	assert.ok(result.toBytes < result.fromBytes);
	assert.equal(result.rows, rows.length);
	assert.equal(result.columns, 4);
	assert.deepEqual(decodeColumnarJson(result.text), rows);
});

test("columnar reduction is identity for invalid, heterogeneous, protected, and never-better JSON", () => {
	for (const original of [
		"not json",
		JSON.stringify([{ a: 1 }, { b: 2 }]),
		JSON.stringify([{ value: "ERROR: protected" }, { value: "ordinary" }]),
		JSON.stringify([{ a: 1 }, { a: 2 }]),
	]) {
		const result = reduceJsonArrayColumnar(original);
		assert.equal(result.reduced, false);
		assert.equal(result.text, original);
		assert.equal(result.toBytes, result.fromBytes);
	}
	assert.equal(decodeColumnarJson('{"$format":"columnar-json-v1","rows":2,"keys":["a"],"columns":[[1]]}'), undefined);
});

test("columnar reduction checks custom evidence patterns on individual lines too", () => {
	const rows = Array.from({ length: 100 }, (_, id) => ({ id, message: id === 45 ? "keep this" : "ordinary" }));
	const text = JSON.stringify(rows, null, 2);
	assert.equal(reduceJsonArrayColumnar(text).reduced, true);
	assert.equal(reduceJsonArrayColumnar(text, { protectedPatterns: [/^\s*"message": "keep this"$/] }).reduced, false);
});

test("columnar reduction fails open when JSON number spelling is not losslessly representable", () => {
	for (const number of ["9007199254740993", "1e400", "-0", "0.10000000000000001"]) {
		const rows = Array.from({ length: 100 }, () => `  {"value":${number},"state":"ready"}`);
		const original = `[\n${rows.join(",\n")}\n]`;
		const result = reduceJsonArrayColumnar(original, { minSavingsBytes: 1, minSavingsRatio: 0 });
		assert.equal(result.reduced, false, `number token ${number} must remain verbatim`);
		assert.equal(result.text, original);
	}
});

test("columnar decoder bounds expansion of zero-column rows", () => {
	const encoded = JSON.stringify({
		$format: "columnar-json-v1",
		rows: 10_001,
		keys: [],
		columns: [],
	});
	assert.equal(decodeColumnarJson(encoded)?.length, undefined);
});

test("output tool matching supports case-insensitive wildcards", () => {
	assert.equal(matchesOutputTool("read", ["*"]), true);
	assert.equal(matchesOutputTool("mcp__github__search", ["mcp__*"]), true);
	assert.equal(matchesOutputTool("web_fetch", ["web_*", "read"]), true);
	assert.equal(matchesOutputTool("bash", ["read", "mcp__*"]), false);
});

test("RTK coexistence requires per-result ownership evidence", () => {
	const base = { outputTools: ["*"] } as const;
	assert.equal(shouldReduceToolResult({ ...base, toolName: "bash" }), true);
	assert.equal(shouldReduceToolResult({ ...base, toolName: "powershell" }), true);
	assert.equal(shouldReduceToolResult({ ...base, toolName: "bash", rtkHandled: true }), false);
	assert.equal(shouldReduceToolResult({ ...base, toolName: "read" }), true);
	assert.equal(shouldReduceToolResult({ ...base, toolName: "web_fetch" }), true);
	assert.equal(shouldReduceToolResult({ ...base, toolName: "mcp__server__query" }), true);
	assert.equal(shouldReduceToolResult({ ...base, toolName: "read", alreadyReduced: true }), false);
	assert.equal(shouldReduceToolResult({ ...base, toolName: "read", rtkHandled: true }), false);
	assert.equal(shouldReduceToolResult({ ...base, toolName: "read", text: "[skill-optimizer: reduced]" }), false);
	assert.equal(isKnownReducedOutput("[rtk: filtered output]"), true);
	for (const toolName of ["read", "web_fetch", "mcp__service__get"]) {
		assert.equal(shouldReduceToolResult({ ...base, toolName, text: "[config]\n[rtk]\nenabled = true" }), true);
	}
	for (const toolName of ["bash", "powershell"]) {
		assert.equal(shouldReduceToolResult({ ...base, toolName, text: "[rtk: filtered output]" }), false);
	}
	assert.equal(isKnownReducedOutput('const marker = "[skill-optimizer:smart; full=";'), false);
});

test("columnar reduction fails open for repeated and interleaved source keys", () => {
	const options = { minSavingsBytes: 1, minSavingsRatio: 0 };
	const rows = Array.from({ length: 100 }, (_, index) => ({ id: index, status: "ok", value: index % 7 }));
	const clean = JSON.stringify(rows, null, 2);
	const baseline = reduceJsonArrayColumnar(clean, options);
	assert.equal(baseline.reduced, true, "control fixture must be reducible");
	assert.deepEqual(decodeColumnarJson(baseline.text), rows);

	// A repeated top-level key: JSON.parse keeps the last value, so encoding rows
	// silently drops the first one. Fail open instead.
	const duplicated = clean.replace('"status": "ok",', '"status": "ok",\n      "status": "duplicate",');
	assert.notEqual(duplicated, clean);
	assert.equal((JSON.parse(duplicated) as Array<{ status: string }>)[0].status, "duplicate");
	const repeated = reduceJsonArrayColumnar(duplicated, options);
	assert.equal(repeated.reduced, false);
	assert.equal(repeated.strategy, "original");
	assert.equal(repeated.text, duplicated);
	assert.equal(repeated.toBytes, repeated.fromBytes);

	// Interleaved key order is heterogeneous even though the key set matches.
	const interleaved = clean.replace(
		/"id": 0,(\s*)"status": "ok",(\s*)"value": 0/,
		(_match, firstGap: string, secondGap: string) => `"status": "ok",${firstGap}"id": 0,${secondGap}"value": 0`,
	);
	assert.notEqual(interleaved, clean);
	const reordered = reduceJsonArrayColumnar(interleaved, options);
	assert.equal(reordered.reduced, false);
	assert.equal(reordered.text, interleaved);

	// Nested duplicates are lost by the same parse, so they fail open too.
	const nestedRows = Array.from({ length: 100 }, (_, index) => ({ id: index, meta: { active: true } }));
	const nestedClean = JSON.stringify(nestedRows, null, 2);
	assert.equal(reduceJsonArrayColumnar(nestedClean, options).reduced, true);
	const nestedDuplicated = nestedClean.replace('"active": true', '"active": true,\n        "active": false');
	assert.notEqual(nestedDuplicated, nestedClean);
	const nested = reduceJsonArrayColumnar(nestedDuplicated, options);
	assert.equal(nested.reduced, false);
	assert.equal(nested.text, nestedDuplicated);
});

test("a second pass over reduced output never grows and keeps counters canonical", () => {
	const options = {
		maxLines: 200,
		maxBytes: 16_000,
		headLines: 40,
		tailLines: 60,
		contextLines: 1,
		minSavingsBytes: 512,
		minSavingsRatio: 0.1,
	};
	const lines = Array.from({ length: 5_000 }, (_, index) => `row ${index} ordinary build output line`);
	lines[2_500] = "ERROR: mid-file failure at src/app.ts:42";
	const first = reduceOutput(lines.join("\n"), options);
	assert.equal(first.reduced, true);

	const second = reduceOutput(first.text, options);
	assert.ok(second.toBytes <= first.toBytes, "a second pass must not grow the text");
	assert.ok(second.text.includes("ERROR: mid-file failure at src/app.ts:42"), "evidence stays verbatim");
	const counter = /^\.\.\. \((\d+) lines omitted\) \.\.\.$/;
	const markers = (text: string): string[] => text.split("\n").filter((line) => line.includes("lines omitted"));
	assert.deepEqual(markers(second.text), markers(first.text));
	assert.equal(markers(first.text).length, 2);
	for (const marker of markers(first.text)) assert.match(marker, counter);
	const omitted = markers(first.text)
		.map((line) => Number(counter.exec(line)![1]))
		.reduce((total, value) => total + value, 0);
	const kept = first.text.split("\n").length - markers(first.text).length;
	assert.equal(omitted + kept, 5_000, "omitted counters describe the original source exactly once");

	// A second pass that must reduce again keeps every marker canonical and
	// never re-counts an already-omitted block.
	const dense = Array.from({ length: 5_000 }, (_, index) => `row ${index} ordinary build output line`);
	for (let index = 0; index < dense.length; index += 50) dense[index] = `ERROR: dense failure at src/app.ts:${index}`;
	const denseFirst = reduceOutput(dense.join("\n"), options);
	assert.equal(denseFirst.reduced, true);
	assert.ok(denseFirst.toLines > options.maxLines, "fixture must still exceed the line budget");
	const denseSecond = reduceOutput(denseFirst.text, options);
	assert.ok(denseSecond.toBytes <= denseFirst.toBytes);
	assert.ok(denseSecond.text.includes("ERROR: dense failure at src/app.ts:450"), "dense evidence survives");
	for (const marker of markers(denseSecond.text)) {
		assert.match(marker, counter);
		assert.ok(Number(counter.exec(marker)![1]) <= 5_000);
	}
});

test("terminal colours cannot hide a diagnostic from either reduction", () => {
	const red = "\u001b[31m", bold = "\u001b[1m", reset = "\u001b[0m";
	const diagnostics = [`${red}ERROR${reset}: bad input`, `${red}FAILED${reset} tests/test_a.py`, `${bold}error${reset}${bold}: could not compile${reset}`,
		`${red}TypeError${reset}: x is not a function`, "[120 more lines in file. Use offset=81 to continue.]"];
	assert.deepEqual(protectedEvidenceLines(diagnostics.join("\n")), diagnostics, "the original bytes are kept");
	for (const line of diagnostics) {
		const lines = Array.from({ length: 900 }, (_, index) => `ordinary progress entry number ${index}`);
		lines[450] = line;
		const original = lines.join("\n");
		assert.ok(reduceOutput(original).text.split("\n").includes(line), line);
		assert.equal(validateExtractedOutput(original, lines.slice(0, 5).join("\n")).rejectionReason, "missing-protected-evidence");
	}
	assert.deepEqual(protectedEvidenceLines(`${red}all good${reset}`), []);
});
