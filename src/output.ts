/**
 * Pure tool-output reduction.
 *
 * The deterministic reducer keeps bounded context around protected evidence. A
 * model-assisted extraction is never trusted directly: it must contain only
 * verbatim source lines, retain every protected line, and save enough UTF-8
 * bytes to justify replacing the original. Rejected extraction falls back to
 * the deterministic reducer, then to the original text.
 */

import { stripVTControlCharacters } from "node:util";

export const OUTPUT_LINE_SEPARATOR = /\r\n|\n|\r/;

/** Evidence that may not be discarded by either reduction strategy. */
export const DEFAULT_OUTPUT_PATTERNS: readonly RegExp[] = [
	/\b(error|errors|errno|failed|failure|fatal|panic|exception|traceback|stack\s?trace|denied|refused|cannot|unable|timed?\s?out|segfault|core dumped|assert(ion)?)\b/i,
	/\b(warning|warn|deprecat(?:ed|ion)?)\b/i,
	// Match a diagnostic class once per identifier, even on long generated names containing '$'.
	/(?<![\w$])[A-Z$][\w$]*(?:Error|Warning|Exception)(?:\s*[:\[]|$)/,
	/^\s*at\s+\S/, // JavaScript and similar stack frames
	/^\s*(?:Caused by:|npm\s+ERR!|error\[E\d+\])/i,
	/\b(?:E\d{2,}|ENOENT|EACCES|EPERM|ECONNRESET|ECONNREFUSED|ETIMEDOUT)\b/,
	/(^|\s)(FAIL|FAILED|not ok|✗|×|✖)(\s|$|:)/i,
	/\b(exit(?:ed)?\s+(?:code|status)|non-zero)\b/i,
	/^\s*(?:(?:tests?|suites?)\s*:\s*.*\bfailed\b|failures?\s*:\s*[1-9]\d*|(?:expected|actual|received)\s*:)/i,
	/(?:^|[\s("'`])(?:[A-Za-z]:[\\/]|\/|\.{0,2}[\\/])?[^\s:()[\]{}"'`]+\.[A-Za-z0-9]{1,12}:\d+(?::\d+)?\b/,
	/^\s*File\s+["'][^"']+["'],\s+line\s+\d+/i,
	/^\[\d+ more lines in file\. Use offset=\d+ to continue\.\]$/, // Pi's read marks a requested limit only in text
	/(?:^\s*(?:[-*]\s*)?(?:constraint|requirement|required|must(?:\s+not)?|do\s+not|never|shall(?:\s+not)?)\b|\b(?:must(?:\s+not)?|shall(?:\s+not)?|is required to)\b)/i,
];

export interface OutputReduceOptions {
	/** Only reduce when the text exceeds this many lines or UTF-8 bytes. */
	maxLines: number;
	maxBytes: number;
	/** Lines kept from the start and end. */
	headLines: number;
	tailLines: number;
	/** UTF-8 byte cap for ordinary kept lines. Protected lines stay verbatim. */
	maxLineBytes: number;
	/** Additional project-specific evidence patterns. Core evidence always applies. */
	patterns: readonly RegExp[];
	/** Ordinary lines retained on each side of protected evidence. */
	contextLines?: number;
	/** A reduction must satisfy both minimums. Set either to zero to disable it. */
	minSavingsBytes?: number;
	minSavingsRatio?: number;
}

export interface OutputReduceResult {
	text: string;
	reduced: boolean;
	fromLines: number;
	toLines: number;
	fromBytes: number;
	toBytes: number;
}

export const DEFAULT_OUTPUT_OPTIONS: Required<OutputReduceOptions> = {
	maxLines: 200,
	maxBytes: 16_000,
	headLines: 40,
	tailLines: 60,
	maxLineBytes: 2_000,
	patterns: DEFAULT_OUTPUT_PATTERNS,
	contextLines: 1,
	minSavingsBytes: 512,
	minSavingsRatio: 0.1,
};

export type ExtractStrategy = "extract" | "smart" | "original";
export type ExtractRejectionReason =
	| "empty-extraction"
	| "non-verbatim-line"
	| "out-of-order-line"
	| "missing-protected-evidence"
	| "insufficient-benefit";

export interface ExtractValidationOptions {
	/** Options for the deterministic fallback. */
	smartOptions?: Partial<OutputReduceOptions>;
	/** Additional lines that both strategies must preserve verbatim. */
	protectedPatterns?: readonly RegExp[];
	/** Extraction and smart fallback must satisfy both minimums. */
	minSavingsBytes?: number;
	minSavingsRatio?: number;
}

export interface ExtractValidationResult extends OutputReduceResult {
	strategy: ExtractStrategy;
	/** Present when model output was rejected, including when smart recovered. */
	rejectionReason?: ExtractRejectionReason;
}

interface ResolvedOutputReduceOptions {
	maxLines: number;
	maxBytes: number;
	headLines: number;
	tailLines: number;
	maxLineBytes: number;
	patterns: readonly RegExp[];
	contextLines: number;
	minSavingsBytes: number;
	minSavingsRatio: number;
}

/** Exact UTF-8 size used by every byte-oriented limit and metric in this module. */
export function utf8ByteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/** Return the longest prefix within `maxBytes`, never splitting a code point. */
export function truncateUtf8Bytes(text: string, maxBytes: number): string {
	if (maxBytes === Number.POSITIVE_INFINITY) return text;
	const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
	if (limit === 0) return "";
	if (utf8ByteLength(text) <= limit) return text;

	let used = 0;
	let end = 0;
	for (const codePoint of text) {
		const bytes = utf8ByteLength(codePoint);
		if (used + bytes > limit) break;
		used += bytes;
		end += codePoint.length;
	}
	return text.slice(0, end);
}

function utf8Suffix(text: string, maxBytes: number): string {
	const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
	if (limit === 0) return "";
	if (utf8ByteLength(text) <= limit) return text;

	let used = 0;
	let start = text.length;
	while (start > 0) {
		let next = start - 1;
		const unit = text.charCodeAt(next);
		if (unit >= 0xdc00 && unit <= 0xdfff && next > 0) {
			const previous = text.charCodeAt(next - 1);
			if (previous >= 0xd800 && previous <= 0xdbff) next--;
		}
		const codePoint = text.slice(next, start);
		const bytes = utf8ByteLength(codePoint);
		if (used + bytes > limit) break;
		used += bytes;
		start = next;
	}
	return text.slice(start);
}

function clipUtf8HeadTail(text: string, maxBytes: number): string {
	if (maxBytes === Number.POSITIVE_INFINITY || utf8ByteLength(text) <= maxBytes) return text;
	const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
	if (limit === 0) return "";
	const marker = "\n...[middle truncated for extraction]...\n";
	const markerBytes = utf8ByteLength(marker);
	if (markerBytes >= limit) return truncateUtf8Bytes(text, limit);

	const contentBudget = limit - markerBytes;
	const headBudget = Math.ceil(contentBudget * 0.6);
	const tailBudget = contentBudget - headBudget;
	return `${truncateUtf8Bytes(text, headBudget)}${marker}${utf8Suffix(text, tailBudget)}`;
}

function nonNegative(value: number | undefined, fallback: number): number {
	if (value === Number.POSITIVE_INFINITY) return value;
	return Number.isFinite(value) ? Math.max(0, value as number) : fallback;
}

function resolveOptions(options: Partial<OutputReduceOptions>): ResolvedOutputReduceOptions {
	return {
		maxLines: Math.floor(nonNegative(options.maxLines, DEFAULT_OUTPUT_OPTIONS.maxLines)),
		maxBytes: Math.floor(nonNegative(options.maxBytes, DEFAULT_OUTPUT_OPTIONS.maxBytes)),
		headLines: Math.floor(nonNegative(options.headLines, DEFAULT_OUTPUT_OPTIONS.headLines)),
		tailLines: Math.floor(nonNegative(options.tailLines, DEFAULT_OUTPUT_OPTIONS.tailLines)),
		maxLineBytes: Math.floor(nonNegative(options.maxLineBytes, DEFAULT_OUTPUT_OPTIONS.maxLineBytes)),
		patterns: options.patterns ?? DEFAULT_OUTPUT_OPTIONS.patterns,
		contextLines: Math.floor(nonNegative(options.contextLines, DEFAULT_OUTPUT_OPTIONS.contextLines)),
		minSavingsBytes: Math.floor(nonNegative(options.minSavingsBytes, DEFAULT_OUTPUT_OPTIONS.minSavingsBytes)),
		minSavingsRatio: Math.min(1, nonNegative(options.minSavingsRatio, DEFAULT_OUTPUT_OPTIONS.minSavingsRatio)),
	};
}

function testPattern(pattern: RegExp, line: string): boolean {
	pattern.lastIndex = 0;
	const matched = pattern.test(line);
	pattern.lastIndex = 0;
	return matched;
}

function matchesAny(line: string, patterns: readonly RegExp[]): boolean {
	// "\u001b[31mERROR" has no word boundary before "ERROR". Colours never hide evidence.
	const plain = line.includes("\u001b") ? stripVTControlCharacters(line) : line;
	return patterns.some((pattern) => testPattern(pattern, plain) || (plain !== line && testPattern(pattern, line)));
}

function combinedEvidencePatterns(additional: readonly RegExp[] | undefined): readonly RegExp[] {
	if (!additional || additional === DEFAULT_OUTPUT_PATTERNS || additional.length === 0) return DEFAULT_OUTPUT_PATTERNS;
	return [...DEFAULT_OUTPUT_PATTERNS, ...additional];
}

/** True only when replacing `fromBytes` satisfies both configured savings floors. */
export function hasMinimumSavings(fromBytes: number, toBytes: number, minBytes: number, minRatio: number): boolean {
	if (fromBytes <= 0 || toBytes >= fromBytes) return false;
	const saved = fromBytes - toBytes;
	return saved >= Math.max(0, minBytes) && saved / fromBytes >= Math.max(0, Math.min(1, minRatio));
}

/** True when a registered command looks like it comes from an RTK extension. */
export function isRtkSource(name: string, path: string, source: string): boolean {
	return [name, path, source].some((value) => /(?:^|[^a-z0-9])rtk(?:[^a-z0-9]|$)/i.test(value));
}

/** Best-effort initial program, including common launchers and quoted executable paths. */
export function commandProgram(command: string): string {
	const words = command.trimStart().replace(/^&\s*/, "").matchAll(/(?:[^\s"'|;&]+|"[^"]*"|'[^']*')+/g);
	let launcher = "";
	for (const [word] of words) {
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
		if (launcher && word.startsWith("-")) {
			if ((launcher === "sudo" && ["-u", "-g", "-D", "--user", "--group", "--chdir"].includes(word))
				|| (launcher === "env" && ["-u", "-C", "--unset", "--chdir"].includes(word))
				|| (launcher === "nice" && word === "-n")) words.next();
			continue;
		}
		const program = word.replace(/^["']|["']$/g, "").replace(/^.*[\\/]/, "").toLowerCase().replace(/\.exe$/, "");
		if (!["sudo", "env", "command", "time", "nice", "nohup"].includes(program)) return program;
		launcher = program;
	}
	return launcher;
}

/** True when the command's program is in the extract-exclusion list. */
export function isExcludedCommand(command: string, exclude: readonly string[]): boolean {
	if (!command || exclude.length === 0) return false;
	const prog = commandProgram(command);
	return exclude.some((entry) => entry.toLowerCase() === prog);
}

/** Collect protected evidence verbatim, including repeated occurrences. */
export function protectedEvidenceLines(
	text: string,
	additionalPatterns: readonly RegExp[] = [],
	max = Number.POSITIVE_INFINITY,
): string[] {
	const patterns = combinedEvidencePatterns(additionalPatterns);
	const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : Number.POSITIVE_INFINITY;
	if (limit === 0) return [];
	const out: string[] = [];
	for (const line of text.split(OUTPUT_LINE_SEPARATOR)) {
		if (matchesAny(line, patterns)) {
			out.push(line);
			if (out.length >= limit) break;
		}
	}
	return out;
}

/**
	* Build the prompt for a model-assisted verbatim selection pass. The command
	* output is clipped by real UTF-8 bytes and retains both head and tail.
	*/
export function buildExtractPrompt(request: string, command: string, output: string, maxBytes = 64_000): { system: string; user: string } {
	const clipped = clipUtf8HeadTail(output, maxBytes);
	const system = [
		"Select the exact COMMAND OUTPUT lines needed for the REQUEST. Do not summarize, rephrase, infer, or invent.",
		"Return only complete lines copied character-for-character, including leading whitespace, in their original order and without duplicates.",
		"No prose, commentary, markdown, code fences, or headers. Never return a line absent from COMMAND OUTPUT.",
		"Always retain errors, warnings, stack frames, exit failures, failed tests and assertions, path-and-line diagnostics, and explicit constraints.",
		"Keep the result minimal. If relevance is unclear, select a representative head and tail plus all protected evidence.",
		"Do not return the synthetic middle-truncation marker.",
	].join("\n");
	const user = `REQUEST:\n${request || "(no explicit request)"}\n\nCOMMAND:\n${command || "(unknown)"}\n\nCOMMAND OUTPUT:\n${clipped}`;
	return { system, user };
}

function truncateLine(line: string, maxLineBytes: number): string {
	const totalBytes = utf8ByteLength(line);
	if (totalBytes <= maxLineBytes) return line;
	const largestMarker = `... (+${totalBytes} bytes)`;
	const markerBudget = utf8ByteLength(largestMarker);
	if (markerBudget >= maxLineBytes) return truncateUtf8Bytes(line, maxLineBytes);
	const prefix = truncateUtf8Bytes(line, maxLineBytes - markerBudget);
	const marker = `... (+${totalBytes - utf8ByteLength(prefix)} bytes)`;
	return `${prefix}${marker}`;
}

function unchangedResult(text: string, lines: number, bytes: number): OutputReduceResult {
	return { text, reduced: false, fromLines: lines, toLines: lines, fromBytes: bytes, toBytes: bytes };
}

/**
	* Deterministically keep head, tail, protected evidence, and bounded evidence
	* context. The original is returned if the result is not materially smaller.
	*/
export function reduceOutput(text: string, options: Partial<OutputReduceOptions> = {}): OutputReduceResult {
	const opts = resolveOptions(options);
	const fromBytes = utf8ByteLength(text);
	const lines = text.split(OUTPUT_LINE_SEPARATOR);
	const fromLines = lines.length;

	if (fromLines <= opts.maxLines && fromBytes <= opts.maxBytes) return unchangedResult(text, fromLines, fromBytes);

	const evidencePatterns = combinedEvidencePatterns(opts.patterns);
	const evidence = new Set<number>();
	const keep = new Set<number>();
	for (let i = 0; i < Math.min(opts.headLines, fromLines); i++) keep.add(i);
	for (let i = Math.max(0, fromLines - opts.tailLines); i < fromLines; i++) keep.add(i);
	for (let i = 0; i < fromLines; i++) {
		if (!matchesAny(lines[i], evidencePatterns)) continue;
		evidence.add(i);
		for (let j = Math.max(0, i - opts.contextLines); j <= Math.min(fromLines - 1, i + opts.contextLines); j++) keep.add(j);
	}

	const sorted = [...keep].sort((a, b) => a - b);
	const out: string[] = [];
	let cursor = 0;
	let changed = false;
	for (const index of sorted) {
		if (index > cursor) {
			out.push(`... (${index - cursor} lines omitted) ...`);
			changed = true;
		}
		const line = evidence.has(index) ? lines[index] : truncateLine(lines[index], opts.maxLineBytes);
		if (line !== lines[index]) changed = true;
		out.push(line);
		cursor = index + 1;
	}
	if (cursor < fromLines) {
		out.push(`... (${fromLines - cursor} lines omitted) ...`);
		changed = true;
	}

	const next = out.join("\n");
	const toBytes = utf8ByteLength(next);
	if (!changed || !hasMinimumSavings(fromBytes, toBytes, opts.minSavingsBytes, opts.minSavingsRatio)) {
		return unchangedResult(text, fromLines, fromBytes);
	}
	return { text: next, reduced: true, fromLines, toLines: out.length, fromBytes, toBytes };
}

function lineCounts(lines: readonly string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
	return counts;
}

function stripOuterEmptyLines(text: string): string[] {
	const lines = text.split(OUTPUT_LINE_SEPARATOR);
	let start = 0;
	let end = lines.length;
	while (start < end && lines[start] === "") start++;
	while (end > start && lines[end - 1] === "") end--;
	return start === 0 && end === lines.length ? lines : lines.slice(start, end);
}

function containsLineOccurrences(lines: readonly string[], required: readonly string[]): boolean {
	const remaining = lineCounts(lines);
	for (const line of required) {
		const count = remaining.get(line) ?? 0;
		if (count === 0) return false;
		remaining.set(line, count - 1);
	}
	return true;
}

function extractionPreservesOrder(originalLines: readonly string[], extractedLines: readonly string[]): boolean {
	let cursor = 0;
	for (const line of extractedLines) {
		while (cursor < originalLines.length && originalLines[cursor] !== line) cursor++;
		if (cursor >= originalLines.length) return false;
		cursor++;
	}
	return true;
}

function extractionPatterns(options: ExtractValidationOptions): readonly RegExp[] {
	return [...(options.smartOptions?.patterns ?? []), ...(options.protectedPatterns ?? [])];
}

function fallbackExtraction(
	original: string,
	reason: ExtractRejectionReason,
	options: ExtractValidationOptions,
): ExtractValidationResult {
	const smart = reduceOutput(original, {
		...options.smartOptions,
		patterns: extractionPatterns(options),
		minSavingsBytes: options.minSavingsBytes ?? options.smartOptions?.minSavingsBytes,
		minSavingsRatio: options.minSavingsRatio ?? options.smartOptions?.minSavingsRatio,
	});
	return {
		...smart,
		strategy: smart.reduced ? "smart" : "original",
		rejectionReason: reason,
	};
}

/**
	* Validate untrusted model extraction and choose extract, deterministic smart,
	* or original. The caller retains the original for its existing recovery path.
	*/
export function validateExtractedOutput(
	original: string,
	extracted: string,
	options: ExtractValidationOptions = {},
): ExtractValidationResult {
	const originalLines = original.split(OUTPUT_LINE_SEPARATOR);
	const fromBytes = utf8ByteLength(original);
	const extractedLines = stripOuterEmptyLines(extracted);
	if (extractedLines.length === 0) return fallbackExtraction(original, "empty-extraction", options);
	if (!containsLineOccurrences(originalLines, extractedLines)) return fallbackExtraction(original, "non-verbatim-line", options);
	if (!extractionPreservesOrder(originalLines, extractedLines)) return fallbackExtraction(original, "out-of-order-line", options);

	const evidence = protectedEvidenceLines(original, extractionPatterns(options));
	if (!containsLineOccurrences(extractedLines, evidence)) {
		return fallbackExtraction(original, "missing-protected-evidence", options);
	}

	const text = extractedLines.join("\n");
	const toBytes = utf8ByteLength(text);
	const minBytes = nonNegative(
		options.minSavingsBytes ?? options.smartOptions?.minSavingsBytes,
		DEFAULT_OUTPUT_OPTIONS.minSavingsBytes,
	);
	const minRatio = Math.min(1, nonNegative(
		options.minSavingsRatio ?? options.smartOptions?.minSavingsRatio,
		DEFAULT_OUTPUT_OPTIONS.minSavingsRatio,
	));
	if (extractedLines.length >= originalLines.length || !hasMinimumSavings(fromBytes, toBytes, minBytes, minRatio)) {
		return fallbackExtraction(original, "insufficient-benefit", options);
	}

	return {
		text,
		reduced: true,
		strategy: "extract",
		fromLines: originalLines.length,
		toLines: extractedLines.length,
		fromBytes,
		toBytes,
	};
}

export interface ColumnarJsonOptions {
	minSavingsBytes?: number;
	minSavingsRatio?: number;
	protectedPatterns?: readonly RegExp[];
}

export interface ColumnarJsonResult {
	text: string;
	reduced: boolean;
	strategy: "columnar-json" | "original";
	fromBytes: number;
	toBytes: number;
	rows: number;
	columns: number;
}

const COLUMNAR_JSON_FORMAT = "columnar-json-v1";

interface ColumnarJsonV1 {
	$format: typeof COLUMNAR_JSON_FORMAT;
	rows: number;
	keys: string[];
	columns: unknown[][];
}

const MAX_EMPTY_COLUMNAR_ROWS = 10_000;
const JSON_NUMBER_TOKEN = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/**
 * Reject number spellings that JavaScript cannot round-trip exactly through
 * JSON.parse/JSON.stringify. The source text is what the model sees, so even
 * safe but non-canonical spellings conservatively stay in their original form.
 */
function hasNonRoundTripJsonNumber(text: string): boolean {
	let inString = false;
	let escaped = false;
	for (let index = 0; index < text.length; index++) {
		const character = text[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (character === "\\") escaped = true;
			else if (character === '"') inString = false;
			continue;
		}
		if (character === '"') {
			inString = true;
			continue;
		}
		if (character !== "-" && !(character >= "0" && character <= "9")) continue;

		JSON_NUMBER_TOKEN.lastIndex = index;
		const match = JSON_NUMBER_TOKEN.exec(text);
		if (!match) return true;
		const token = match[0];
		const value = Number(token);
		if (!Number.isFinite(value)
			|| Object.is(value, -0)
			|| (Number.isInteger(value) && !Number.isSafeInteger(value))
			|| String(value) !== token) return true;
		index += token.length - 1;
	}
	return false;
}

/** JSON structural whitespace, kept allocation-free. */
function isJsonWhitespaceCode(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 13; // space, tab, LF, CR
}

/**
 * Count every JSON object key token in the source literal. A key is a string
 * token followed by a colon, which in valid JSON can only be a member name,
 * whatever the nesting depth. JSON.parse silently drops duplicate keys, so this
 * count is the only cheap way to prove the source has no key that parsing lost.
 */
function countJsonKeyTokens(text: string): number {
	let inString = false;
	let escaped = false;
	let count = 0;
	for (let index = 0; index < text.length; index++) {
		const character = text[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (character === "\\") escaped = true;
			else if (character === '"') {
				inString = false;
				let lookahead = index + 1;
				while (lookahead < text.length && isJsonWhitespaceCode(text.charCodeAt(lookahead))) lookahead++;
				if (text.charCodeAt(lookahead) === 58) count++; // ":"
			}
			continue;
		}
		if (character === '"') inString = true;
	}
	return count;
}

const MAX_PARSED_KEY_DEPTH = 128;

/**
 * Count the keys the parsed value actually retained. A mismatch with the source
 * token count means the literal carried duplicate keys, so the only lossless
 * result is the untouched original.
 */
function countParsedKeys(value: unknown, depth = 0): number {
	if (depth > MAX_PARSED_KEY_DEPTH) return -1;
	if (Array.isArray(value)) {
		let total = 0;
		for (const item of value) {
			const counted = countParsedKeys(item, depth + 1);
			if (counted < 0) return -1;
			total += counted;
		}
		return total;
	}
	if (!value || typeof value !== "object") return 0;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record);
	let total = keys.length;
	for (const key of keys) {
		const counted = countParsedKeys(record[key], depth + 1);
		if (counted < 0) return -1;
		total += counted;
	}
	return total;
}

/** Decode only the self-describing lossless columnar format emitted below. */
export function decodeColumnarJson(text: string): unknown[] | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const encoded = value as Partial<ColumnarJsonV1>;
	const rowCount = encoded.rows;
	if (encoded.$format !== COLUMNAR_JSON_FORMAT
		|| typeof rowCount !== "number"
		|| !Number.isInteger(rowCount)
		|| rowCount < 0
		|| !Array.isArray(encoded.keys)
		|| (encoded.keys.length === 0 && rowCount > MAX_EMPTY_COLUMNAR_ROWS)
		|| !encoded.keys.every((key) => typeof key === "string")
		|| new Set(encoded.keys).size !== encoded.keys.length
		|| !Array.isArray(encoded.columns)
		|| encoded.columns.length !== encoded.keys.length
		|| !encoded.columns.every((column) => Array.isArray(column) && column.length === rowCount)) {
		return undefined;
	}
	const rows: unknown[] = [];
	for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
		rows.push(Object.fromEntries(encoded.keys.map((key, columnIndex) => [key, encoded.columns![columnIndex][rowIndex]])));
	}
	return rows;
}

/**
 * Losslessly encode a homogeneous JSON object array as columns. The transform is
 * accepted only after an internal round trip and only when the complete encoded
 * result is materially smaller. Protected evidence always forces identity.
 */
export function reduceJsonArrayColumnar(text: string, options: ColumnarJsonOptions = {}): ColumnarJsonResult {
	const fromBytes = utf8ByteLength(text);
	const original = (): ColumnarJsonResult => ({
		text,
		reduced: false,
		strategy: "original",
		fromBytes,
		toBytes: fromBytes,
		rows: 0,
		columns: 0,
	});
	// Most large tool results are logs. Avoid scanning every line twice before smart reduction.
	if (!/^\s*\[/.test(text) || protectedEvidenceLines(text, options.protectedPatterns, 1).length > 0
		|| matchesAny(text, options.protectedPatterns ?? [])) return original();

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return original();
	}
	if (!Array.isArray(parsed) || parsed.length < 2) return original();
	if (hasNonRoundTripJsonNumber(text)) return original();
	if (parsed.some((row) => !row || typeof row !== "object" || Array.isArray(row))) return original();
	const records = parsed as Array<Record<string, unknown>>;
	const keys = Object.keys(records[0]);
	for (let i = 1; i < records.length; i++) {
		const rowKeys = Object.keys(records[i]);
		if (rowKeys.length !== keys.length || rowKeys.some((key, index) => key !== keys[index])) return original();
	}
	// Object.keys is already deduplicated, so a repeated key in the source literal
	// would be encoded lossily. Compare source key tokens against retained keys.
	const parsedKeys = countParsedKeys(parsed);
	if (parsedKeys < 0 || countJsonKeyTokens(text) !== parsedKeys) return original();
	const encoded: ColumnarJsonV1 = {
		$format: COLUMNAR_JSON_FORMAT,
		rows: records.length,
		keys,
		columns: keys.map((key) => records.map((record) => record[key])),
	};
	const candidate = JSON.stringify(encoded);
	const decoded = decodeColumnarJson(candidate);
	if (!decoded || JSON.stringify(decoded) !== JSON.stringify(parsed)) return original();
	const toBytes = utf8ByteLength(candidate);
	const minBytes = Math.max(0, Math.floor(options.minSavingsBytes ?? 256));
	const minRatio = Math.min(1, Math.max(0, options.minSavingsRatio ?? 0.05));
	if (!hasMinimumSavings(fromBytes, toBytes, minBytes, minRatio)) return original();
	return {
		text: candidate,
		reduced: true,
		strategy: "columnar-json",
		fromBytes,
		toBytes,
		rows: records.length,
		columns: keys.length,
	};
}

export interface ToolResultReductionDecision {
	toolName: string;
	outputTools: readonly string[];
	rtkHandled?: boolean;
	alreadyReduced?: boolean;
	text?: string;
}

function wildcardMatch(value: string, pattern: string): boolean {
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
	return new RegExp(`^${escaped}$`, "i").test(value);
}

/** Case-insensitive exact/glob matching for configured output tool names. */
export function matchesOutputTool(toolName: string, outputTools: readonly string[]): boolean {
	return outputTools.some((pattern) => pattern.length > 0 && wildcardMatch(toolName, pattern));
}

/** Keep Pi's limit notices and RTK's own summaries visible on both live and replayed results. */
export function outputOwner(details: unknown): "pi" | "rtk" | undefined {
	if (!details || typeof details !== "object") return undefined;
	const info = details as Record<string, unknown>;
	if (typeof info.fullOutputPath === "string"
		|| (info.truncation as { truncated?: unknown } | undefined)?.truncated === true
		|| typeof info.matchLimitReached === "number" || info.linesTruncated === true
		|| typeof info.entryLimitReached === "number" || typeof info.resultLimitReached === "number") return "pi";
	return info.rtkHandled === true || info.reducedBy === "rtk" ? "rtk" : undefined;
}

/** A file containing a TOML [rtk] section is not shell output. Untyped callers stay conservative. */
export function isRtkSummary(text: string, toolName?: string): boolean {
	return (!toolName || toolName === "bash" || toolName === "powershell") && /^\[rtk(?::|\])/im.test(text);
}

/** Recognize outputs already replaced by this extension, history dedup, or RTK. */
export function isKnownReducedOutput(text: string, toolName?: string): boolean {
	return text.startsWith(`{"$format":"${COLUMNAR_JSON_FORMAT}",`)
		|| /^\[skill-optimizer:[^\r\n\]]*\]$/m.test(text)
		|| /^\[duplicate tool result; same-as=htr:[A-Za-z0-9_-]{43}\]$/m.test(text)
		|| isRtkSummary(text, toolName);
}

/**
 * Per-result coexistence decision. Mere RTK presence is not ownership evidence:
 * only an explicit handled flag or a recognizable reduction suppresses AUTO.
 */
export function shouldReduceToolResult(options: ToolResultReductionDecision): boolean {
	if (!matchesOutputTool(options.toolName, options.outputTools)) return false;
	if (options.alreadyReduced || options.rtkHandled || (options.text && isKnownReducedOutput(options.text, options.toolName))) return false;
	return true;
}
