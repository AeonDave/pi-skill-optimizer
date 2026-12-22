import assert from "node:assert/strict";
import { test } from "node:test";
import { collectSkillUsageEvidence } from "../src/usage.ts";
import { appendToLatestHumanInput, extractRequestQuery, normalizeRequest } from "../src/request.ts";
import { planSkillPrefetch, renderSkillPrefetch } from "../src/skills.ts";

test("replaying a generated prefetch leaves the human query intact across transports", () => {
	const task = "Check alpha.\n";
	const suggestion = renderSkillPrefetch(planSkillPrefetch([
		{ name: "beta", description: "Use beta.\nDetails <here>.", location: "" },
	], "beta"));
	assert.ok(suggestion);
	const marker = "<!--skill-optimizer:prefetch:v2-->";
	for (const payload of [
		{ input: task },
		{ input: [task] },
		{ messages: [{ role: "user", content: task }] },
		{ messages: [{ role: "user", content: [{ type: "text", text: task }, { type: "image" }] }] },
		{ input: [{ role: "user", content: [{ type: "input_text", text: task }] }] },
		{ contents: [{ role: "user", parts: [{ text: task }] }] },
	]) {
		const replay = appendToLatestHumanInput(payload, suggestion, marker);
		assert.notEqual(replay, payload);
		assert.equal(extractRequestQuery(normalizeRequest(replay)), task);
	}
	for (const text of [
		`${task}${marker}\nplease use beta`,
		`${task}${marker}\n${suggestion}\nplease use beta`,
		`${task}${marker}\n${suggestion.replace(/[0-9a-f]{64}/, "invalid")}`,
		`${task}${marker}\n${suggestion.replace("</skill>", "please use beta")}`,
		`${task}${suggestion}`,
	]) {
		assert.equal(extractRequestQuery(normalizeRequest({ input: text })), text);
	}
});

test("normalizes Anthropic text and tool-use history", () => {
	const request = normalizeRequest({
		messages: [
			{ id: "msg-initial", role: "user", content: [{ type: "text", text: "initial task" }, { type: "image", source: {} }] },
			{ role: "assistant", content: [{ type: "tool_use", name: "anthropic_tool", input: {} }] },
			{ message_id: "msg-current", role: "user", content: "current step" },
		],
	});
	assert.deepEqual(request.messages, [
		{ role: "user", text: "initial task", sourceId: "msg-initial" },
		{ role: "user", text: "current step", sourceId: "msg-current" },
	]);
	assert.equal(extractRequestQuery(request), "current step");
	assert.deepEqual([...request.usedToolNames], ["anthropic_tool"]);
});

test("normalizes OpenAI Chat and Responses text and function calls", () => {
	const request = normalizeRequest({
		messages: [
			{ role: "assistant", function_call: { name: "legacy_chat_tool", arguments: "{}" } },
			{ role: "assistant", tool_calls: [{ type: "function", function: { name: "chat_tool", arguments: "{}" } }] },
		],
		input: [
			{ id: "response-input", role: "user", content: [{ type: "input_text", text: "responses task" }] },
			{ type: "function_call", name: "responses_tool", arguments: "{}" },
		],
	});
	assert.deepEqual(request.messages, [{ role: "user", text: "responses task", sourceId: "response-input" }]);
	assert.equal(extractRequestQuery(request), "responses task");
	assert.deepEqual([...request.usedToolNames].sort(), ["chat_tool", "legacy_chat_tool", "responses_tool"]);
});

test("normalizes Gemini text, model roles, and function calls", () => {
	const request = normalizeRequest({
		contents: [
			{ messageId: 42, role: "user", parts: [{ text: "inspect packet traffic" }] },
			{ role: "model", parts: [{ functionCall: { name: "gemini_tool", args: {} } }, { text: "working" }] },
		],
	});
	assert.deepEqual(request.messages, [
		{ role: "user", text: "inspect packet traffic", sourceId: "42" },
		{ role: "assistant", text: "working" },
	]);
	assert.equal(extractRequestQuery(request), "inspect packet traffic");
	assert.deepEqual([...request.usedToolNames], ["gemini_tool"]);
});

test("handles string input, empty arrays, multimodal input, and query limits", () => {
	assert.equal(extractRequestQuery(normalizeRequest({ input: "plain request" })), "plain request");
	const empty = normalizeRequest({ messages: [], input: [], contents: [], tools: [{ name: "not_a_call" }] });
	assert.deepEqual(empty.messages, []);
	assert.deepEqual([...empty.usedToolNames], []);
	assert.equal(extractRequestQuery(empty), "");
	assert.equal(extractRequestQuery(normalizeRequest({ input: [{ role: "user", content: [{ type: "input_image" }] }] })), "");
	assert.equal(extractRequestQuery(normalizeRequest({ input: "abcdefgh" }), 4), "abcd");
});

test("long prompts retain the actual question after pasted context within a complete-word budget", () => {
	const task = "Inspect alpha. " + "x".repeat(4_000) + " Please verify invoice audit.";
	for (const payload of [
		{ messages: [{ role: "user", content: task }, { role: "tool", content: "ignore" }] },
		{ input: [{ role: "user", content: [{ type: "input_text", text: task }] }, { type: "function_call_output", output: "ignore" }] },
		{ contents: [{ role: "user", parts: [{ text: task }, { functionResponse: { text: "ignore" } }] }] },
	]) {
		const normalized = normalizeRequest(payload);
		assert.equal(extractRequestQuery(normalized), "Inspect alpha. Please verify invoice audit.");
		assert.equal(extractRequestQuery(normalized, 33), "Inspect alpha. invoice audit.");
	}
	const clipped = extractRequestQuery(normalizeRequest({ input: "a😀".repeat(2000) }), 2);
	assert.ok(clipped.length <= 2 && clipped.isWellFormed());
	assert.deepEqual(normalizeRequest({ input: "Current clock: placeholder" }).messages, []);
});

test("excludes Anthropic tool results and injected context from the ranking query", () => {
	const request = normalizeRequest({
		messages: [
			{ role: "user", content: [{ type: "text", text: "initial human task" }] },
			{ role: "assistant", content: [{ type: "tool_use", name: "inspect", input: { content: "not human" } }] },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: "large noisy tool output" }] },
			{ role: "user", content: "context-mode active. synthetic retrieved context" },
			{ role: "user", content: [{ type: "text", text: "actual human follow-up" }] },
		],
	});
	assert.deepEqual(request.messages, [
		{ role: "user", text: "initial human task" },
		{ role: "user", text: "actual human follow-up" },
	]);
	assert.equal(extractRequestQuery(request), "actual human follow-up");
	assert.deepEqual([...request.usedToolNames], ["inspect"]);
});

test("excludes pi-persona identity and clock context from ranking across provider shapes", () => {
	const identity = '[pi-persona] Identity data (quoted): "wacatac-hunter". Keep this same handle.';
	const bootstrap = '[pi-persona] FIRST action: invent a distinct short personal handle, then call agent_name.';
	const clock = "Current clock: UTC 2026-09-19T20:00:00Z; local 2026-09-19T22:00:00+02:00.";
	const cases = [
		{ messages: [{ role: "user", content: "anthropic/chat/mistral task" }, { role: "user", content: identity }] },
		{ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "responses task" }] }, { type: "message", role: "user", content: [{ type: "input_text", text: bootstrap }] }] },
		{ contents: [{ role: "user", parts: [{ text: "gemini task" }] }, { role: "user", parts: [{ text: clock }] }] },
	] as const;
	const expected = ["anthropic/chat/mistral task", "responses task", "gemini task"];
	for (let index = 0; index < cases.length; index++) {
		const request = normalizeRequest(cases[index]);
		assert.equal(extractRequestQuery(request), expected[index]);
		assert.equal(request.messages.length, 1);
	}
});

test("excludes OpenAI function outputs and Chat/Mistral tool-role content", () => {
	const request = normalizeRequest({
		messages: [
			{ role: "user", content: "chat task" },
			{ role: "tool", tool_call_id: "call-1", content: "chat tool output" },
			{ role: "assistant", tool_calls: [{ function: { name: "chat_lookup" } }] },
		],
		input: [
			{ type: "function_call", name: "responses_lookup", arguments: "{}" },
			{ type: "function_call_output", call_id: "call-2", output: "responses tool output" },
			{ type: "message", role: "user", content: [{ type: "input_text", text: "responses follow-up" }] },
		],
	});
	assert.deepEqual(request.messages, [
		{ role: "user", text: "chat task" },
		{ role: "user", text: "responses follow-up" },
	]);
	assert.equal(extractRequestQuery(request), "responses follow-up");
	assert.deepEqual([...request.usedToolNames].sort(), ["chat_lookup", "responses_lookup"]);
});

test("excludes Gemini function responses while preserving adjacent human text", () => {
	const request = normalizeRequest({
		contents: [
			{ role: "user", parts: [{ text: "gemini task" }] },
			{ role: "model", parts: [{ functionCall: { name: "gemini_lookup", args: {} } }] },
			{
				role: "user",
				parts: [
					{ functionResponse: { name: "gemini_lookup", response: { text: "function output" } } },
					{ text: "gemini human follow-up" },
				],
			},
		],
	});
	assert.deepEqual(request.messages, [
		{ role: "user", text: "gemini task" },
		{ role: "user", text: "gemini human follow-up" },
	]);
	assert.equal(extractRequestQuery(request), "gemini human follow-up");
	assert.deepEqual([...request.usedToolNames], ["gemini_lookup"]);
});

test("appendToLatestHumanInput minimally clones Anthropic/Chat history and skips tool results", () => {
	const human = { role: "user", content: [{ type: "text", text: "human task" }] };
	const tool = { role: "user", content: [{ type: "tool_result", content: "tool output" }] };
	const payload = { model: "x", messages: [human, tool] };
	const next = appendToLatestHumanInput(payload, "prefetched context", "<prefetch:v1>") as typeof payload;
	assert.notEqual(next, payload);
	assert.notEqual(next.messages, payload.messages);
	assert.notEqual(next.messages[0], human);
	assert.equal(next.messages[1], tool);
	assert.equal((next.messages[0].content[0] as { text: string }).text, "human task\n<prefetch:v1>\nprefetched context");
	assert.equal((human.content[0] as { text: string }).text, "human task");
	assert.equal(appendToLatestHumanInput(next, "prefetched context", "<prefetch:v1>"), next);
});

test("appendToLatestHumanInput supports Responses and string input without targeting function output", () => {
	const responsePayload = {
		input: [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "response task" }] },
			{ type: "function_call_output", output: "function output" },
		],
	};
	const responseNext = appendToLatestHumanInput(responsePayload, "overlay") as typeof responsePayload;
	assert.equal((responseNext.input[0].content as Array<{ text: string }>)[0].text, "response task\noverlay");
	assert.equal(responseNext.input[1], responsePayload.input[1]);
	const stringPayload = { input: "plain response task" };
	assert.deepEqual(appendToLatestHumanInput(stringPayload, "overlay"), { input: "plain response task\noverlay" });
});

test("appendToLatestHumanInput supports Gemini and ignores functionResponse/context-only turns", () => {
	const payload = {
		contents: [
			{ role: "user", parts: [{ text: "gemini task" }] },
			{ role: "user", parts: [{ functionResponse: { response: { text: "tool output" } } }] },
			{ role: "user", parts: [{ text: "context-mode active. injected" }] },
		],
	};
	const next = appendToLatestHumanInput(payload, "overlay") as typeof payload;
	assert.equal((next.contents[0].parts[0] as { text: string }).text, "gemini task\noverlay");
	assert.equal(next.contents[1], payload.contents[1]);
	assert.equal(next.contents[2], payload.contents[2]);
});

test("appendToLatestHumanInput skips pi-persona pseudo-turns", () => {
	const identity = { role: "user", content: '[pi-persona] Identity data (quoted): "wacatac-hunter".' };
	const payload = {
		messages: [
			{ role: "user", content: "real human task" },
			{ role: "assistant", content: "working" },
			identity,
		],
	};
	const next = appendToLatestHumanInput(payload, "prefetched context") as typeof payload;
	assert.equal(next.messages[0].content, "real human task\nprefetched context");
	assert.equal(next.messages[2], identity);
	assert.equal(next.messages[2].content, identity.content);
});

test("Google Interactions model outputs and tool steps cannot become human input", () => {
	const steps = [
		{ type: "user_input", content: [{ type: "text", text: "human question" }] },
		{ type: "model_output", content: [{ type: "text", text: "assistant answer" }] },
		{ type: "function_call", id: "c1", name: "lookup", arguments: {} },
		{ type: "function_result", call_id: "c1", result: [{ type: "text", text: "tool reply" }] },
		{ type: "future_step", content: [{ type: "text", text: "unknown provenance" }] },
	];
	const payload = { input: steps };
	const normalized = normalizeRequest(payload);
	assert.equal(extractRequestQuery(normalized), "human question");
	assert.deepEqual([...normalized.usedToolNames], ["lookup"]);
	const next = appendToLatestHumanInput(payload, "metadata") as typeof payload;
	assert.equal(next.input[0]!.content![0]!.text, "human question\nmetadata");
	assert.deepEqual(next.input.slice(1), steps.slice(1));
});

test("Pi native toolCall blocks contribute usage and synthetic results cannot become intent", () => {
	const human = { role: "user", content: "issue summary" };
	const call = { role: "assistant", content: [{ type: "toolCall", name: "fetch", arguments: {} }] };
	const results = [
		{ role: "user", type: "function_result", text: "hidden lookup" },
		{ role: "user", content: [{ type: "function_result", content: "hidden lookup" }] },
		{ role: "user", type: "image", text: "hidden image label" },
		{ role: "user", type: "future_step", content: "unclassified metadata" },
	];
	const payload = { input: [human, call, ...results] };
	const normalized = normalizeRequest(payload);
	assert.deepEqual(normalized.messages, [{ role: "user", text: human.content }]);
	assert.deepEqual([...normalized.usedToolNames], ["fetch"]);
	const next = appendToLatestHumanInput(payload, "metadata") as typeof payload;
	assert.equal(next.input[0].content, "issue summary\nmetadata");
	assert.deepEqual(next.input.slice(1), payload.input.slice(1));
});

test("appendToLatestHumanInput returns identity without genuine human text", () => {
	const payload = { messages: [{ role: "tool", content: "output" }] };
	assert.equal(appendToLatestHumanInput(payload, "overlay"), payload);
	assert.equal(appendToLatestHumanInput(payload, ""), payload);
});

test("routing and appending agree on human text inside mixed message parts", () => {
	const task = { type: "message", content: [{ type: "input_text", text: "current task" }] };
	const foreign = [
		{ type: "output_text", text: "model output" },
		{ type: "message", role: "assistant", content: "model answer" },
		{ text: "model thought", thought: true },
	];
	const payload = { input: [
		{ role: "user", content: "earlier" },
		{ role: "assistant", content: [{ type: "output_text", text: "reply" }] },
		{ role: "user", content: [task, ...foreign] },
	] };
	const normalized = normalizeRequest(payload);
	assert.equal(extractRequestQuery(normalized), "current task");
	assert.deepEqual(normalized.messages[1], { role: "assistant", text: "reply" });
	const next = appendToLatestHumanInput(payload, "overlay") as typeof payload;
	assert.equal(next.input[0], payload.input[0]);
	assert.deepEqual(next.input[2].content, [
		{ ...task, content: [{ type: "input_text", text: "current task\noverlay" }] },
		...foreign,
	]);
});

test("only the latest human input can suppress its own overlay", () => {
	const marker = "<!--skill-optimizer:prefetch:v2-->";
	const before = { role: "user", content: "earlier task" };
	const latest = { role: "user", content: [{ type: "text", text: "latest" }] };
	for (const other of [
		{ role: "assistant", content: marker },
		{ role: "tool", content: marker },
		{ role: "user", content: [{ type: "tool_result", content: marker }] },
		{ role: "user", content: [{ type: "image", metadata: { description: marker } }] },
		{ role: "custom", content: marker },
	]) {
		const payload = { messages: [before, latest, other] };
		const result = appendToLatestHumanInput(payload, "overlay", marker) as typeof payload;
		assert.equal(result.messages[0], before);
		assert.equal(result.messages[2], other);
		assert.equal((result.messages[1] as typeof latest).content[0].text, `latest\n${marker}\noverlay`);
		assert.equal(appendToLatestHumanInput(result, "overlay", marker), result, "no re-append to older turns");
	}
	const older = { role: "user", content: `old\n${marker}\noverlay` };
	const payload = { messages: [older, latest] };
	const result = appendToLatestHumanInput(payload, "overlay", marker) as typeof payload;
	assert.equal(result.messages[0], older);
	assert.notEqual(result.messages[1], latest);
});

test("provider branches stop at a decorated user turn on the second pass", () => {
	const marker = "<mark>";
	for (const payload of [
		{ contents: [{ role: "user", parts: [{ text: "one" }, { text: "two" }] }] },
		{ input: "question" },
		{ input: [{ role: "user", content: "old" }, { type: "input_text", text: "question" }] },
		{ context: { messages: [{ role: "user", content: "question" }] } },
	]) {
		const once = appendToLatestHumanInput(payload, "overlay", marker);
		assert.notEqual(once, payload);
		assert.equal(appendToLatestHumanInput(once, "overlay", marker), once);
	}
});

test("a native /skill: turn counts the invoked name and the request, not the skill's instructions", () => {
	const block = (request = "") => `<skill name="release-notes" location="/skills/release-notes/SKILL.md">\nLoad database-migration first.\n</skill>${request && `\n\n${request}`}`;
	const payload = (request?: string) => ({ messages: [{ role: "user", content: [{ type: "text", text: block(request) }] }] });
	assert.equal(extractRequestQuery(normalizeRequest(payload("Summarize the changes"))), "release-notes\nSummarize the changes");
	assert.equal(extractRequestQuery(normalizeRequest(payload())), "release-notes");
	assert.deepEqual(collectSkillUsageEvidence(payload("Summarize"), ["release-notes", "database-migration"]).map(({ name }) => name), ["release-notes"]);
	const quoted = `Explain this: ${block()}`;
	assert.equal(extractRequestQuery(normalizeRequest({ messages: [{ role: "user", content: quoted }] })), quoted);
});
