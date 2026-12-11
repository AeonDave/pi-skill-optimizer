/** Offline provider and CLI shared by the packed smoke and request benchmark. */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type Json = Record<string, any>;

export function respondOpenAiStream(res: ServerResponse, completion: Json): void {
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
	const choice = completion.choices[0];
	const message = choice.message;
	const deltas: Json[] = [];
	if (message.tool_calls) {
		deltas.push({ role: "assistant", tool_calls: message.tool_calls.map((call: Json, index: number) => ({
			index,
			id: call.id,
			type: call.type,
			function: call.function,
		})) });
	} else {
		deltas.push({ role: "assistant", content: message.content ?? "" });
	}
	for (const delta of deltas) {
		res.write(`data: ${JSON.stringify({ id: completion.id, object: "chat.completion.chunk", created: completion.created, model: completion.model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
	}
	res.write(`data: ${JSON.stringify({ id: completion.id, object: "chat.completion.chunk", created: completion.created, model: completion.model, choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }] })}\n\n`);
	res.end("data: [DONE]\n\n");
}

export async function readBody(req: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks);
}

export function textResponse(text: string, id: string): Json {
	return {
		id: `blackbox-${id}`,
		object: "chat.completion",
		created: 1,
		model: "fixture",
		choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	};
}

export function callResponse(name: string, args: Json, id: string): Json {
	return {
		id: `blackbox-${id}`,
		object: "chat.completion",
		created: 1,
		model: "fixture",
		choices: [{
			index: 0,
			finish_reason: "tool_calls",
			message: {
				role: "assistant",
				content: null,
				tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
			},
		}],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	};
}

export function getToolResult(request: Json, toolName: string): string | undefined {
	const messages: Json[] = request.messages ?? [];
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "tool" || typeof message.tool_call_id !== "string") continue;
		const matchingCall = messages.slice(0, index).some((previous) => previous.role === "assistant"
			&& (previous.tool_calls ?? []).some((call: Json) => call.id === message.tool_call_id
				&& call.function?.name === toolName));
		if (matchingCall && typeof message.content === "string") return message.content;
	}
	return undefined;
}

export function resolvePiCommand(): { command: string; prefixArgs: string[] } {
	const configured = process.env.PI_CLI;
	if (configured) {
		if (configured.toLowerCase().endsWith(".js")) return { command: process.execPath, prefixArgs: [configured] };
		if (process.platform === "win32" && configured.toLowerCase().endsWith(".cmd")) {
			throw new Error("On Windows, PI_CLI must point to Pi's cli.js entrypoint.");
		}
		return { command: configured, prefixArgs: [] };
	}
	const packageEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	const cliPath = join(dirname(packageEntry), "bundle", "cli.js");
	assert.ok(existsSync(cliPath), `Pi CLI entrypoint missing: ${cliPath}`);
	return { command: process.execPath, prefixArgs: [cliPath] };
}
