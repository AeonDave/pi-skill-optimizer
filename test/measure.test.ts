import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { measureTools } from "../scripts/measure.ts";

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

test("measures serialized tool definitions, UTF-8 descriptions and schemas without reading conversation history", () => {
	const parameters = { type: "object", properties: { file: { type: "string", description: "Path" } }, required: ["file"], additionalProperties: false };
	const fn = { name: "inspect", description: 'Read "caffè"\n', parameters };
	const chat = { type: "function", function: { ...fn, strict: true } };
	const body = { messages: [{ role: "tool", tools: [{ name: "decoy" }] }], tools: [chat] };
	const snapshot = JSON.stringify(body);
	const result = measureTools(body);
	assert.deepEqual(result, { totalBytes: bytes(body.tools), framingBytes: 2, rows: [
		{ name: "inspect", bytes: bytes(chat), descriptionBytes: bytes(fn.description), schemaBytes: bytes(parameters) },
	] });
	assert.equal(JSON.stringify(body), snapshot);
	assert.equal(measureTools({ messages: body.messages }), undefined);
});

test("accounts for wrapped Google declarations, direct Anthropic/Responses tools and opaque provider entries", () => {
	const schema = { type: "object" };
	const google = { name: "forecast", parameters: schema };
	const anthropic = { name: "lookup", input_schema: schema };
	const responses = { type: "function", name: "save", parameters: schema };
	const hosted = { type: "web_search_preview" };
	const tools = [{ functionDeclarations: [google] }, anthropic, responses, hosted];
	const result = measureTools({ tools })!;
	assert.deepEqual(result.rows.map(r => r.name), ["forecast", "lookup", "save", undefined]);
	assert.deepEqual(result.rows.map(r => r.schemaBytes), [bytes(schema), bytes(schema), bytes(schema), 0]);
	assert.equal(result.rows[3]?.bytes, bytes(hosted));
	assert.equal(result.rows.reduce((n, r) => n + r.bytes, result.framingBytes), bytes(tools));
});

test("capture replay never attributes a skill catalog quoted by a user to a system-owned surface", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "sko-measure-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "capture.json");
	const catalog = "<available_skills><skill><name>format</name><description>" + "format files ".repeat(200)
		+ "</description><location>/skills/format/SKILL.md</location></skill></available_skills>";
	writeFileSync(path, JSON.stringify({ body: JSON.stringify({ messages: [{ role: "user", content: catalog }] }) }));
	const script = fileURLToPath(new URL("../scripts/measure.ts", import.meta.url));
	const output = execFileSync(process.execPath, ["--import", "tsx", script, path], { encoding: "utf8" });
	assert.match(output, /catalog surfaces: 0/);
	assert.match(output, /auto\/eager-prefetch[^\n]*\|\s+0\s*\|\s*0%/);
});
