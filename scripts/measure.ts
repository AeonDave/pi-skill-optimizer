/**
 * Replay catalog optimization on a captured provider request and attribute its tool declarations.
 * Run with node --import tsx scripts/measure.ts <path-to-captured-request.json>.
 */
import { readFileSync } from "node:fs";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { optimizePayload } from "../src/optimize.ts";

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requestBody(value: unknown): JsonObject {
	let candidate = isObject(value) && "body" in value ? value.body : value;
	if (typeof candidate === "string") candidate = JSON.parse(candidate) as unknown;
	if (!isObject(candidate)) throw new Error("capture must contain a provider request object or { body: ... }");
	return candidate;
}

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

interface ToolBytes {
	name?: string;
	bytes: number;
	descriptionBytes: number;
	schemaBytes: number;
}

/** Count compact UTF-8 JSON as sent in the tools array. A provider wrapper is counted only once. */
export function measureTools(body: JsonObject): { totalBytes: number; framingBytes: number; rows: ToolBytes[] } | undefined {
	if (!Array.isArray(body.tools)) return;
	const rows: ToolBytes[] = [];
	function record(raw: unknown, definition: unknown): void {
		const row: ToolBytes = { bytes: bytes(raw), descriptionBytes: 0, schemaBytes: 0 };
		if (isObject(definition) && typeof definition.name === "string") {
			row.name = definition.name;
			if (typeof definition.description === "string") row.descriptionBytes = bytes(definition.description);
			const schema = definition.parameters ?? definition.input_schema ?? definition.parametersJsonSchema;
			if (schema !== undefined) row.schemaBytes = bytes(schema);
		}
		rows.push(row);
	}
	for (const tool of body.tools) {
		if (isObject(tool) && Array.isArray(tool.functionDeclarations)) {
			for (const declaration of tool.functionDeclarations) record(declaration, declaration);
		} else {
			record(tool, isObject(tool) && tool.type === "function" && isObject(tool.function) ? tool.function : tool);
		}
	}
	const totalBytes = bytes(body.tools);
	return { totalBytes, framingBytes: totalBytes - rows.reduce((sum, row) => sum + row.bytes, 0), rows };
}

function main(capturePath: string): void {
	const body = requestBody(JSON.parse(readFileSync(capturePath, "utf8")) as unknown);
	// The capture supplies the request, not a trusted profile or the session's tool-routing baseline.
	const base = optimizePayload(body, { ...DEFAULT_CONFIG, prefetchTarget: 0, prefetchMin: 0, prefetchMax: 0, prefetchBudgetChars: 0 });
	const eager = optimizePayload(body, DEFAULT_CONFIG);
	const baseline = bytes(body);
	console.log(`\ncaptured provider request: ${baseline} UTF-8 bytes (~${Math.round(baseline / 4)} estimated tokens)`);
	console.log(`catalog surfaces: ${base.budget.catalogs}; stable fingerprints: ${base.fingerprints.length}; eager prefetches: ${eager.selected.length}\n`);
	console.log("arm/surface          | UTF-8 bytes | est tokens | bytes saved | saved");
	console.log("---------------------|-------------|------------|-------------|------");
	for (const [label, size] of [
		["baseline/request", baseline], ["auto/base-cache", bytes(base.next)], ["auto/eager-prefetch", bytes(eager.next)],
	] as const) {
		const saved = baseline - size;
		console.log(`${label.padEnd(20)} | ${String(size).padStart(11)} | ${String(Math.round(size / 4)).padStart(10)} | ${String(saved).padStart(11)} | ${Math.round(100 * saved / baseline)}%`);
	}
	if (eager.selected.length) console.log("\nEager prefetch: " + eager.selected.join(", "));
	const tools = measureTools(body);
	if (!tools) return;
	console.log(`\nCaptured tools array: ${tools.totalBytes} UTF-8 bytes including ${tools.framingBytes} array/group framing bytes.`);
	console.log("Largest declarations (bytes; description and schema columns count serialized values only):");
	console.table(tools.rows.sort((a, b) => b.bytes - a.bytes).slice(0, 10).map(row => ({
		tool: row.name === undefined ? "(provider entry)" : JSON.stringify(row.name),
		bytes: row.bytes, description: row.descriptionBytes, schema: row.schemaBytes,
	})));
}

if (import.meta.main) {
	const capturePath = process.argv[2];
	if (!capturePath) {
		console.error("usage: node --import tsx scripts/measure.ts <path-to-captured-request.json>");
		process.exitCode = 2;
	} else main(capturePath);
}
