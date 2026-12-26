import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { deduplicateToolResultHistory, type HistoryToolResult } from "../src/history.ts";

const large = (value: string): string => value.repeat(5_000);

test("lone-surrogate history stays unchanged without ambiguous recovery handles", () => {
	const first = "ordinary content " + "\ud800";
	const second = "ordinary content " + "\ud801";
	const results = [{ content: first }, { content: second }, { content: first }];
	const reduced = deduplicateToolResultHistory(results, { minBytes: 0 });
	assert.equal(reduced.next, results);
	assert.equal(reduced.duplicates, 0);
	assert.equal(reduced.artifacts.length, 0);
	const valid = "ordinary 🦋 content".repeat(100);
	assert.equal(deduplicateToolResultHistory([
		{ content: valid }, { content: valid },
	], { minBytes: 0 }).duplicates, 1);
});

test("preserves stable handles while distinguishing representations and text-block boundaries", () => {
	const text = large("stable representation ");
	const oneBlock = [{ type: "text", text }];
	const joinedText = `${text}\n${text}`;
	const oneJoinedBlock = [{ type: "text", text: joinedText }];
	const twoBlocks = [{ type: "text", text }, { type: "text", text }];
	const input = [
		{ content: text }, { content: text },
		{ content: oneBlock }, { content: oneBlock.map((block) => ({ ...block })) },
		{ content: joinedText }, { content: oneJoinedBlock }, { content: twoBlocks },
	];
	const result = deduplicateToolResultHistory(input);
	const expectedId = `htr:${createHash("sha256").update(`string\0${text}`).digest("base64url")}`;
	assert.equal(result.duplicates, 2);
	assert.equal(result.artifacts.length, 2);
	assert.equal(result.artifacts[0]?.id, expectedId, "string handles retain their established fingerprint format");
	assert.equal(result.next[0], input[0]);
	assert.equal(result.next[1]?.content, `[duplicate tool result; same-as=${expectedId}]`);
	assert.equal(result.next[4], input[4], "string and single-block representations remain distinct");
	assert.equal(result.next[5], input[5]);
	assert.equal(result.next[6], input[6], "different block boundaries remain distinct");
	const retained = deduplicateToolResultHistory([{ content: text }, { content: text }], {
		retainedIds: new Set([expectedId]),
		maxArtifacts: 1,
	});
	assert.equal(retained.duplicates, 1, "legacy handles remain reusable when the artifact budget is full");
	assert.equal(retained.artifacts[0]?.id, expectedId);
});

test("never changes nested results marked with parentToolCallId", () => {
	const text = large("nested result ");
	const input = [
		{ content: text },
		{ content: text, parentToolCallId: "parent-call" },
		{ content: text, parentToolCallId: "parent-call" },
	];
	const result = deduplicateToolResultHistory(input);
	assert.equal(result.next, input);
	assert.equal(result.duplicates, 0);
	assert.deepEqual(result.artifacts, []);
});

test("keeps the first exact result and replaces only later duplicates with recoverable opaque references", () => {
	const text = large("alpha ");
	const input: HistoryToolResult[] = [
		{ content: text, toolName: "shell" },
		{ content: text, toolName: "shell" },
		{ content: large("different "), toolName: "shell" },
	];
	const result = deduplicateToolResultHistory(input);
	assert.notEqual(result.next, input);
	assert.equal(result.next[0], input[0]);
	assert.equal(result.next[0].content, text);
	assert.match(String(result.next[1].content), /^\[duplicate tool result; same-as=htr:[A-Za-z0-9_-]{43}\]$/);
	assert.equal(result.next[2], input[2]);
	assert.equal(result.duplicates, 1);
	assert.equal(result.artifacts.length, 1);
	assert.equal(result.resolve(result.artifacts[0].id), result.artifacts[0]);
	assert.equal(result.artifacts[0].content, text);
	assert.equal(result.resolve("htr:invalid"), undefined);
	assert.equal(input[1].content, text);
});

test("deduplication is monotonic and remains able to compact newly appended duplicates", () => {
	const text = large("stable ");
	const first = deduplicateToolResultHistory([{ content: text }, { content: text }]);
	const second = deduplicateToolResultHistory(first.next);
	assert.equal(second.next, first.next);
	assert.equal(second.duplicates, 0);
	const appended = [...first.next, { content: text }];
	const third = deduplicateToolResultHistory(appended);
	assert.equal(third.duplicates, 1);
	assert.equal(third.next[0].content, text);
	assert.match(String(third.next[2].content), /same-as=htr:/);
	assert.equal(third.resolve(third.artifacts[0].id)?.text, text);
});

test("history references stay within the bounded artifact admission budget", () => {
	const inputs: HistoryToolResult[] = [];
	for (let index = 0; index < 129; index++) {
		const text = large(`distinct result ${index} `);
		inputs.push({ content: text }, { content: text });
	}
	const result = deduplicateToolResultHistory(inputs, { minBytes: 0, maxArtifacts: 128 });
	assert.equal(result.duplicates, 128);
	assert.equal(result.artifacts.length, 128);
	assert.equal(result.next[256], inputs[256]);
	assert.equal(result.next[257], inputs[257]);
	for (const item of result.next) {
		if (typeof item.content !== "string" || !item.content.includes("same-as=htr:")) continue;
		const id = item.content.match(/same-as=(htr:[A-Za-z0-9_-]{43})/)?.[1];
		assert.ok(id, "reference should contain a valid htr handle");
		assert.ok(result.resolve(id), `emitted reference ${id} must resolve in this view`);
	}
});

test("repeated contexts reuse admitted handles without evicting them or admitting past the cap", () => {
	const firstText = large("retained result ");
	const secondText = large("new result ");
	const first = deduplicateToolResultHistory(
		[{ content: firstText }, { content: firstText }, { content: firstText }],
		{ minBytes: 0, maxArtifacts: 1 },
	);
	assert.equal(first.duplicates, 2, "one admitted handle can be reused for every duplicate in the same pass");
	assert.equal(first.artifacts.length, 1);
	const retainedIds = new Set(first.artifacts.map((artifact) => artifact.id));
	const repeatedContext = [...first.next, { content: secondText }, { content: secondText }];
	const second = deduplicateToolResultHistory(repeatedContext, {
		minBytes: 0,
		maxArtifacts: 1,
		retainedIds,
	});
	assert.equal(second.duplicates, 0, "a new artifact should remain literal after the cap is full");
	assert.equal(second.next, repeatedContext);
	assert.equal(second.next[1]?.content, first.next[1]?.content, "the existing reference remains unchanged");
	assert.equal(second.next[2]?.content, first.next[2]?.content, "repeated references to the admitted handle remain unchanged");
	assert.equal(first.resolve(first.artifacts[0]!.id)?.text, firstText, "the admitted handle remains resolvable");
});

test("history leaves native limits, RTK results and existing recovery markers intact", () => {
	const content = large("plain text ");
	const details = [
		{ fullOutputPath: "native.log" }, { truncation: { truncated: true } },
		{ matchLimitReached: 100 }, { entryLimitReached: 500 }, { resultLimitReached: 1000 },
		{ linesTruncated: true }, { rtkHandled: true }, { reducedBy: "rtk" },
	];
	const results = details.map((details) => ({ content, details }));
	const marked = [{ content: `[rtk:shortened]\n${content}` }, { content: `${content}\n[skill-optimizer:smart; full=sko:test]` }];
	const input = [{ content }, ...results, ...marked, ...marked, { content }];
	const result = deduplicateToolResultHistory(input);
	assert.equal(result.duplicates, 1, "only the final plain copy can become a reference");
	for (let i = 0; i < input.length - 1; i++) assert.equal(result.next[i], input[i]);
});

test("an RTK section in a file is data, but shell markers still protect that result", () => {
	const content = "[rtk]\n" + large("setting = true\n");
	const read = { toolName: "read", content };
	const shell = { toolName: "bash", content };
	for (const results of [[shell, read, read], [read, shell, read], [read, read, shell]]) {
		const pass = deduplicateToolResultHistory(results);
		assert.equal(pass.duplicates, 1);
		assert.equal(pass.next[results.indexOf(shell)], shell);
		assert.equal(pass.next[results.indexOf(read)], read);
	}
});

test("history deduplicates only text while keeping each structured result", () => {
	const content = large("plain text ");
	const input = [
		{ content, structuredContent: { count: 11 } },
		{ content, structuredContent: { count: 17 }, details: { truncation: { truncated: false } } },
	];
	const result = deduplicateToolResultHistory(input);
	assert.equal(result.duplicates, 1);
	assert.equal(result.next[0], input[0]);
	assert.equal(result.next[1].structuredContent, input[1].structuredContent);
	assert.equal(result.next[1].details, input[1].details);
});

test("history checks evidence only once per duplicated result and never on unique results", () => {
	const visits: string[] = [];
	const marker = /special note/;
	const matches = marker.test.bind(marker);
	marker.test = (line) => { visits.push(line); return matches(line); };
	const unique = { content: large("unique ") };
	const held = { content: large("special note ") };
	const regular = { content: large("regular ") };
	const input = [unique, held, regular, held, regular, held, regular];
	const result = deduplicateToolResultHistory(input, { protectedPatterns: [marker] });
	assert.equal(result.duplicates, 2);
	assert.equal(result.next[3], held);
	assert.equal(result.next[5], held);
	assert.deepEqual(visits, [held.content, regular.content]);
});

test("never changes errors, protected evidence, images, mixed content, or small results", () => {
	const error = large("fatal failure ");
	const explicitError = large("plain but marked ");
	const imageContent = [{ type: "text", text: large("visual ") }, { type: "image", data: "abc" }];
	const mixedContent = [{ type: "text", text: large("mixed ") }, { type: "json", value: {} }];
	const input: HistoryToolResult[] = [
		{ content: "small" }, { content: "small" },
		{ content: error }, { content: error },
		{ content: explicitError, isError: true }, { content: explicitError, isError: true },
		{ content: imageContent }, { content: imageContent },
		{ content: mixedContent }, { content: mixedContent },
	];
	const result = deduplicateToolResultHistory(input);
	assert.equal(result.next, input);
	assert.equal(result.duplicates, 0);
	assert.deepEqual(result.artifacts, []);
});

test("a low size threshold never expands a duplicate into a larger reference", () => {
	for (const content of ["alpha", [{ type: "text", text: "alpha" }]]) {
		const input = [{ content }, { content }];
		const result = deduplicateToolResultHistory(input, { minBytes: 0 });
		assert.equal(result.next, input);
		assert.equal(result.duplicates, 0);
		assert.deepEqual(result.artifacts, []);
	}
});

test("text-block metadata remains verbatim instead of reusing another result's artifact", () => {
	const text = large("source content ");
	const input = [
		{ content: [{ type: "text", text, annotations: [{ source: "first" }] }] },
		{ content: [{ type: "text", text, annotations: [{ source: "second" }] }] },
		{ content: [{ type: "text", text }, { type: "text", text, citations: ["evidence"] }] },
		{ content: [{ type: "text", text }, { type: "text", text, citations: ["evidence"] }] },
	];
	const result = deduplicateToolResultHistory(input);
	assert.equal(result.next, input);
	assert.equal(result.duplicates, 0);
	assert.deepEqual(result.artifacts, []);
});

test("supports exact multi-text-block duplicates without touching their first view", () => {
	const blocks = [{ type: "text", text: large("one ") }, { type: "text", text: large("two ") }];
	const input = [{ content: blocks }, { content: blocks.map((block) => ({ ...block })) }];
	const result = deduplicateToolResultHistory(input);
	assert.equal(result.duplicates, 1);
	assert.equal(result.next[0].content, blocks);
	assert.ok(Array.isArray(result.next[1].content));
	assert.equal((result.next[1].content as Array<{ type: string }>).length, 1);
	assert.equal(result.artifacts[0].content, blocks);
});
