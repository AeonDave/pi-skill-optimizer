import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ExtensionAPI, ExtensionContext, Skill } from "@earendil-works/pi-coding-agent";
import skillOptimizer from "../src/index.ts";
import { getProfilePaths, getStatsPath, getGlobalUsagePath } from "../src/config.ts";
import { hashSkill } from "../src/profile.ts";
import { INIT_PROFILE_VERSION } from "../src/init-prompt.ts";

type HookHandler = (event: any, ctx: ExtensionContext) => unknown;
type RuntimeTool = {
	name: string;
	execute: (
		toolCallId: string,
		params: unknown,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: ExtensionContext,
	) => Promise<unknown>;
};

interface RuntimeOptions {
	config?: Record<string, unknown>;
	initialTools?: Array<{ name: string; description: string; exposure?: "direct" | "codemode" | "deferred" | "hidden" }>;
	initialActive?: string[];
	hostRefuses?: string;
	skills?: Skill[];
	hasUI?: boolean;
}

function createRuntime(options: RuntimeOptions = {}) {
	const root = mkdtempSync(join(tmpdir(), "sko-runtime-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const tempEnvironment = Object.fromEntries(["TEMP", "TMP", "TMPDIR"].map((key) => [key, process.env[key]]));
	const tempPath = join(root, "temp");
	mkdirSync(tempPath);
	for (const key of Object.keys(tempEnvironment)) process.env[key] = tempPath;
	const optimizerEnvironment = Object.fromEntries(Object.entries(process.env)
		.filter(([key]) => key.startsWith("PI_SKILL_OPTIMIZER_")));
	for (const key of Object.keys(optimizerEnvironment)) delete process.env[key];
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	const configPath = join(agentDir, "skill-optimizer", "config.json");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(join(agentDir, "skill-optimizer"), { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const writeConfig = (config: Record<string, unknown>): void => {
		writeFileSync(configPath, JSON.stringify(config), "utf8");
	};
	writeConfig(options.config ?? {});

	const handlers = new Map<string, HookHandler[]>();
	const commands = new Map<string, (args: string, ctx: ExtensionContext) => unknown>();
	const tools = new Map<string, RuntimeTool>();
	const notifications: string[] = [];
	const statuses: Array<string | undefined> = [];
	const entries: Array<{ type: string; customType: string; data: unknown }> = [];
	const allTools = new Map<string, unknown>(
		(options.initialTools ?? []).map((tool) => [tool.name, tool]),
	);
	const activeTools = new Set(options.initialActive ?? []);
	let loadoutWrites = 0;
	const api = {
		registerToolRenderer() {},
		registerTool(definition: unknown) {
			const tool = definition as RuntimeTool;
			tools.set(tool.name, tool);
			allTools.set(tool.name, definition);
			activeTools.add(tool.name);
		},
		registerCommand(name: string, definition: { handler: (args: string, ctx: ExtensionContext) => unknown }) {
			commands.set(name, definition.handler);
		},
		appendEntry(customType: string, data: unknown) {
			entries.push({ type: "custom", customType, data });
		},
		on(name: string, handler: HookHandler) {
			const registered = handlers.get(name) ?? [];
			registered.push(handler);
			handlers.set(name, registered);
			return () => {};
		},
		getCommands() { return []; },
		getSettings() { return {}; },
		getAllTools() { return [...allTools.values()]; },
		getActiveTools() { return [...activeTools]; },
		setActiveTools(names: string[]) {
			loadoutWrites++;
			activeTools.clear();
			for (const name of names) if (name !== options.hostRefuses) activeTools.add(name);
		},
	};
	skillOptimizer(api as unknown as ExtensionAPI);

	const ctx = {
		cwd,
		isProjectTrusted: () => true,
		model: { provider: "test", id: "test-model" },
		sessionManager: { getBranch: () => entries },
		getSystemPromptOptions: () => ({ skills: options.skills ?? [] }),
		hasUI: options.hasUI ?? true,
		ui: {
			notify(message: string) { notifications.push(message); },
			setStatus(_key: string, text: string | undefined) { statuses.push(text); },
		},
	} as unknown as ExtensionContext;

	return {
		root,
		cwd,
		ctx,
		tools,
		activeTools,
		loadoutWrites: () => loadoutWrites,
		notifications,
		statuses,
		entries,
		writeConfig,
		setHostToolExposure(name: string, exposure: "direct" | "codemode" | "deferred" | "hidden"): void {
			const tool = allTools.get(name) as { name: string; description: string } | undefined;
			assert.ok(tool, `unknown host tool ${name}`);
			allTools.set(name, { ...tool, exposure });
			if (exposure === "hidden") activeTools.delete(name);
		},
		addHostTool(tool: { name: string; description: string; exposure?: "direct" | "codemode" | "deferred" | "hidden" }): void {
			allTools.set(tool.name, tool);
			if (tool.exposure !== "deferred" && tool.exposure !== "codemode" && tool.exposure !== "hidden") {
				activeTools.add(tool.name);
			}
		},
		reload(): void {
			handlers.clear();
			commands.clear();
			skillOptimizer(api as unknown as ExtensionAPI);
		},
		async fire(name: string, event: unknown): Promise<unknown[]> {
			const forwarded = name === "before_agent_start" ? { messageType: "user", ...event as object } : event;
			const results: unknown[] = [];
			for (const handler of handlers.get(name) ?? []) results.push(await handler(forwarded, ctx));
			if (name === "before_agent_start") {
				for (const handler of handlers.get("agent_start") ?? []) await handler({ type: "agent_start" }, ctx);
			}
			return results;
		},
		async command(args = ""): Promise<void> {
			const handler = commands.get("skill-optimizer");
			assert.ok(handler, "missing skill-optimizer command");
			await handler(args, ctx);
		},
		dispose(): void {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			for (const key of Object.keys(process.env)) {
				if (key.startsWith("PI_SKILL_OPTIMIZER_")) delete process.env[key];
			}
			for (const [key, value] of Object.entries(optimizerEnvironment)) process.env[key] = value;
			for (const [key, value] of Object.entries(tempEnvironment)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(root, { recursive: true, force: true });
		},
	};
}

test("the project configuration and profile follow Pi's current workspace trust", async () => {
	const runtime = createRuntime();
	try {
		const dir = join(runtime.cwd, ".pi", "skill-optimizer");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "config.json"), JSON.stringify({ outputMode: "extract" }));
		writeFileSync(join(dir, "profile.json"), JSON.stringify({ critical: ["local-handbook"] }));
		for (const trusted of [false, true, false]) {
			runtime.ctx.isProjectTrusted = () => trusted;
			await runtime.command();
			const status = runtime.notifications.at(-1)!;
			assert.match(status, trusted ? /output:\s+extract/ : /output:\s+smart/);
			assert.equal(status.includes("local-handbook"), trusted);
			assert.equal(status.includes(join(dir, "profile.json")), trusted);
		}
	} finally { runtime.dispose(); }
});

async function beforePrompt(runtime: ReturnType<typeof createRuntime>, prompt: string): Promise<void> {
	await runtime.fire("before_agent_start", {
		prompt,
		systemPromptOptions: { sections: {}, skills: [] },
	});
}

const INIT_NOTICE = "Optional setup: run `/skill-optimizer init` to improve skill matching (may incur model costs).";

function modelSkill(name = "typescript"): Skill {
	return {
		name,
		description: "Use when reviewing TypeScript implementation details.",
		location: "",
		disableModelInvocation: false,
		sourceInfo: { scope: "user" },
	} as unknown as Skill;
}

function executeTool(
	runtime: ReturnType<typeof createRuntime>,
	name: string,
	params: unknown,
): Promise<unknown> {
	const tool = runtime.tools.get(name);
	assert.ok(tool, `missing registered tool ${name}`);
	return tool.execute("test-call", params, undefined, undefined, runtime.ctx);
}

test("tool selection replans at each human prompt while search activation is additive", async () => {
	const runtime = createRuntime({
		config: { toolPrefetchMax: 1 },
		initialTools: [
			{ name: "read", description: "Read a file." },
			{ name: "tool_search", description: "Pi built-in tool search." },
			{ name: "database_query", description: "Query PostgreSQL database migrations and rollback state." },
			{ name: "browser_accessibility", description: "Run Playwright browser accessibility tests." },
			{ name: "admin_console", description: "Manage administrator accounts and permissions." },
		],
		initialActive: ["read", "tool_search", "database_query", "browser_accessibility"],
	});
	try {
		await beforePrompt(runtime, "Review the PostgreSQL migration rollback.");
		assert.ok(runtime.activeTools.has("database_query"));
		assert.ok(runtime.activeTools.has("tool_search"), "initially active Pi builtin tool_search was deactivated");
		assert.ok(runtime.activeTools.has("optimizer_tool_search"), "optimizer_tool_search was not kept active");
		assert.ok(!runtime.activeTools.has("browser_accessibility"));
		assert.ok(!runtime.activeTools.has("admin_console"));

		await beforePrompt(runtime, "Run Playwright browser accessibility tests.");
		assert.ok(runtime.activeTools.has("browser_accessibility"));
		assert.ok(runtime.activeTools.has("database_query"), "Pi would record a withdrawal and never offer the tool again");
		assert.ok(!runtime.activeTools.has("admin_console"));

		const search = await executeTool(runtime, "optimizer_tool_search", { query: "PostgreSQL migration rollback" });
		const searchText = (search as { content: Array<{ text: string }> }).content[0].text;
		const searchNames = (JSON.parse(searchText) as { results: Array<{ name: string }> }).results.map((tool) => tool.name);
		assert.ok(!searchNames.includes("admin_console"));

		await beforePrompt(runtime, "Review the PostgreSQL migration rollback.");
		assert.ok(runtime.activeTools.has("database_query"));
		for (const name of searchNames) assert.ok(runtime.activeTools.has(name), `${name} was stranded after optimizer_tool_search`);
		assert.ok(!runtime.activeTools.has("admin_console"));
	} finally {
		runtime.dispose();
	}
});

test("initial persona tool restrictions are not widened by optimizer helpers or searchable tools", async () => {
	const runtime = createRuntime({
		initialTools: [
			{ name: "read", description: "Read files.", exposure: "direct" },
			{ name: "admin_console", description: "Manage administrator accounts.", exposure: "direct" },
			{ name: "issue_tracker_find", description: "Find issue tracker tickets.", exposure: "deferred" },
		],
		initialActive: ["read", "admin_console"],
	});
	try {
		// Simulate pi-persona's explicit tool allowlist before the optimizer's first planning pass.
		runtime.activeTools.clear();
		runtime.activeTools.add("read");
		await beforePrompt(runtime, "Find issue tracker tickets and inspect admin accounts.");
		assert.deepEqual([...runtime.activeTools], ["read"]);

		const searched = await executeTool(runtime, "optimizer_tool_search", { query: "issue tracker tickets" });
		const page = JSON.parse((searched as { content: Array<{ text: string }> }).content[0]!.text) as {
			results: Array<{ name: string }>;
			activated: string[];
		};
		assert.deepEqual(page.activated, []);
		assert.ok(!page.results.some(({ name }) => name === "issue_tracker_find"));
		assert.ok(!runtime.activeTools.has("optimizer_tool_search"));
		assert.ok(!runtime.activeTools.has("skill_search"));
		assert.ok(!runtime.activeTools.has("retrieve_output"));
	} finally {
		runtime.dispose();
	}
});

test("search and alwaysTools cannot declare a deferred tool again after an external narrowing that keeps the resolver", async () => {
	const runtime = createRuntime({
		config: { alwaysTools: ["ticket_lookup"] },
		initialTools: [{ name: "ticket_lookup", description: "Issue ticket lookup", exposure: "deferred" }],
	});
	try {
		await beforePrompt(runtime, "");
		assert.ok(runtime.activeTools.delete("ticket_lookup"));
		await beforePrompt(runtime, "Issue ticket lookup");
		assert.ok(!runtime.activeTools.has("ticket_lookup"));
		await executeTool(runtime, "optimizer_tool_search", { query: "ticket_lookup" });
		assert.ok(!runtime.activeTools.has("ticket_lookup"));
		runtime.activeTools.add("ticket_lookup");
		await beforePrompt(runtime, "");
		assert.ok(runtime.activeTools.has("ticket_lookup"), "Pi can grant an individual tool again");
		runtime.activeTools.delete("ticket_lookup");
		await beforePrompt(runtime, "");
		assert.ok(!runtime.activeTools.has("ticket_lookup"));
		await runtime.fire("session_start", {});
		await beforePrompt(runtime, "");
		assert.ok(runtime.activeTools.has("ticket_lookup"), "a new session establishes its own host selection");
	} finally { runtime.dispose(); }
});

test("planning and search respect case-sensitive tool grants and report only host-accepted names", async () => {
	const runtime = createRuntime({
		hostRefuses: "deferred_lookup",
		initialTools: [
			{ name: "Ticket", description: "Lookup tickets" }, { name: "ticket", description: "Delete tickets" },
			{ name: "deferred_lookup", description: "Lookup rockets", exposure: "deferred" },
		],
		initialActive: ["Ticket"],
	});
	try {
		await beforePrompt(runtime, "Lookup tickets");
		assert.ok(!runtime.activeTools.has("ticket"));
		const response = await executeTool(runtime, "optimizer_tool_search", { query: "deferred_lookup" });
		assert.deepEqual((response as { details: { activated: string[] } }).details.activated, []);
		assert.ok(!runtime.activeTools.has("ticket"));
	} finally { runtime.dispose(); }
});

test("an unchanged loadout never asks Pi to rebuild its system prompt", async () => {
	const runtime = createRuntime();
	try {
		await runtime.fire("session_start", {});
		await beforePrompt(runtime, "Hello");
		await beforePrompt(runtime, "Another turn");
		assert.equal(runtime.loadoutWrites(), 0);
	} finally { runtime.dispose(); }
});

test("a hidden MCP tool does not withdraw unrelated AUTO deferrals or override a persona", async () => {
	for (const narrowed of [false, true]) {
		const runtime = createRuntime({
			config: { toolPrefetchMax: 1 },
			initialTools: [
				{ name: "read", description: "Read files.", exposure: "direct" },
				{ name: "database_query", description: "Query PostgreSQL database migrations.", exposure: "direct" },
				{ name: "browser_accessibility", description: "Run Playwright browser accessibility tests.", exposure: "direct" },
				{ name: "mcp__docs__find", description: "Look up manuals.", exposure: "direct" },
			],
			initialActive: ["read", "database_query", "browser_accessibility", "mcp__docs__find"],
		});
		try {
			await beforePrompt(runtime, "Review PostgreSQL database migrations.");
			assert.ok(!runtime.activeTools.has("browser_accessibility"));
			runtime.setHostToolExposure("mcp__docs__find", "hidden");
			if (narrowed) runtime.activeTools.delete("database_query");
			await beforePrompt(runtime, "Run Playwright browser accessibility tests.");
			assert.equal(runtime.activeTools.has("browser_accessibility"), !narrowed);
			assert.equal(runtime.activeTools.has("database_query"), !narrowed);
			assert.ok(!runtime.activeTools.has("mcp__docs__find"));
		} finally { runtime.dispose(); }
	}
});

test("only a real MCP exposure change exempts a missing name from the narrower allowlist", async () => {
	for (const exposure of ["direct", "deferred", "codemode"] as const) {
		const runtime = createRuntime({
			config: { toolPrefetchMax: 1 },
			initialTools: [
				{ name: "read", description: "Read a file." },
				{ name: "invoices", description: "Find customer invoices and billing totals." },
				{ name: "forecast", description: "Weather forecast for a city." },
				{ name: "mcp__docs__find", description: "Find documentation.", exposure },
			],
			initialActive: ["read", "invoices", "forecast", "mcp__docs__find"],
		});
		try {
			await beforePrompt(runtime, "Show customer invoices and billing totals");
			assert.ok(!runtime.activeTools.has("forecast"));
			if (exposure === "direct") runtime.setHostToolExposure("mcp__docs__find", "deferred");
			runtime.activeTools.delete("mcp__docs__find");
			await beforePrompt(runtime, "Weather forecast for a city");
			assert.equal(runtime.activeTools.has("forecast"), exposure === "direct");
			await executeTool(runtime, "optimizer_tool_search", { query: "forecast" });
			assert.equal(runtime.activeTools.has("forecast"), exposure === "direct");
			assert.ok(!runtime.activeTools.has("mcp__docs__find"));
		} finally { runtime.dispose(); }
	}
});

test("an unexplained host withdrawal remains authoritative even if the tool also becomes hidden", async () => {
	const runtime = createRuntime({
		config: { toolPrefetchMax: 1 },
		initialTools: [
			{ name: "read", description: "Read a file." },
			{ name: "invoices", description: "Find customer invoices and billing totals." },
			{ name: "forecast", description: "Weather forecast for a city." },
		],
		initialActive: ["read", "invoices", "forecast"],
	});
	try {
		await beforePrompt(runtime, "Show customer invoices and billing totals");
		assert.ok(!runtime.activeTools.has("forecast"));
		runtime.setHostToolExposure("invoices", "hidden");
		await beforePrompt(runtime, "Weather forecast for a city");
		assert.ok(!runtime.activeTools.has("forecast"));
	} finally { runtime.dispose(); }
});

test("external persona narrowing after optimizer planning resets its permission baseline", async () => {
	const runtime = createRuntime({
		config: { toolPrefetchMax: 1 },
		initialTools: [
			{ name: "read", description: "Read files.", exposure: "direct" },
			{ name: "database_query", description: "Query PostgreSQL database migrations.", exposure: "direct" },
			{ name: "browser_accessibility", description: "Run Playwright browser accessibility tests.", exposure: "direct" },
			{ name: "issue_tracker_find", description: "Find issue tracker tickets.", exposure: "deferred" },
		],
		initialActive: ["read", "database_query", "browser_accessibility"],
	});
	try {
		await beforePrompt(runtime, "Run Playwright browser accessibility tests.");
		assert.ok(runtime.activeTools.has("browser_accessibility"));
		assert.ok(!runtime.activeTools.has("database_query"));

		// A persona transition is authoritative even though the optimizer narrowed tools on its prior turn.
		runtime.activeTools.clear();
		runtime.activeTools.add("read");
		await beforePrompt(runtime, "Find issue tracker tickets.");
		assert.deepEqual([...runtime.activeTools], ["read"]);
		const searched = await executeTool(runtime, "optimizer_tool_search", { query: "issue tracker tickets" });
		const page = JSON.parse((searched as { content: Array<{ text: string }> }).content[0]!.text) as {
			activated: string[];
		};
		assert.deepEqual(page.activated, []);
		assert.ok(!runtime.activeTools.has("issue_tracker_find"));
		assert.ok(!runtime.activeTools.has("browser_accessibility"));
		assert.ok(!runtime.activeTools.has("optimizer_tool_search"));
	} finally {
		runtime.dispose();
	}
});

test("an inactive tool with a protected name can still be found and activated", async () => {
	const runtime = createRuntime({ initialTools: [{ name: "webfetch", description: "Fetch a web page", exposure: "deferred" }] });
	try {
		await beforePrompt(runtime, "");
		assert.ok(!runtime.activeTools.has("webfetch"));
		const response = await executeTool(runtime, "optimizer_tool_search", { query: "webfetch" });
		assert.deepEqual((response as { details: { activated: string[] } }).details.activated, ["webfetch"]);
		assert.ok(runtime.activeTools.has("webfetch"));
	} finally { runtime.dispose(); }
});

test("activating a protected result does not break the next page of the same search", async () => {
	const runtime = createRuntime({ config: { toolSearchPageSize: 1 }, initialTools: [
		{ name: "webfetch", description: "Remote page reader", exposure: "deferred" },
		{ name: "websearch", description: "Remote page finder", exposure: "deferred" },
	] });
	const search = async (cursor?: string) => JSON.parse(((await executeTool(runtime, "optimizer_tool_search", { query: "remote page", ...(cursor ? { cursor } : {}) })) as { content: Array<{ text: string }> }).content[0]!.text) as { results: Array<{ name: string }>; activated: string[]; nextCursor?: string };
	try {
		await beforePrompt(runtime, "");
		const first = await search();
		assert.equal(first.activated.length, 1);
		assert.ok(first.nextCursor);
		const second = await search(first.nextCursor);
		assert.deepEqual([first.results[0]!.name, second.results[0]!.name].sort(), ["webfetch", "websearch"]);
	} finally { runtime.dispose(); }
});

test("a recovered window that stops before the end says where to continue", async () => {
	const runtime = createRuntime();
	try {
		await runtime.fire("session_start", {});
		const lines = Array.from({ length: 450 }, (_, index) => `ordinary progress entry number ${index + 1}`);
		const [reduced] = await runtime.fire("tool_result", { toolName: "bash", input: { command: "build" }, content: [{ type: "text", text: lines.join("\n") }], isError: false });
		const id = /full=(sko:[A-Za-z0-9_-]{43})/.exec((reduced as { content: Array<{ text: string }> }).content[0]!.text)?.[1];
		assert.ok(id);
		const seen: string[] = [];
		let startLine: number | undefined;
		for (let page = 0; page < 5; page++) {
			const { content } = await executeTool(runtime, "retrieve_output", { id, ...(startLine ? { startLine } : {}) }) as { content: Array<{ text: string }> };
			seen.push(content[0]!.text);
			const next = /startLine=(\d+)/.exec(content[1]?.text ?? "")?.[1];
			if (!next) { assert.equal(content.length, 1); break; }
			assert.match(content[1]!.text, /of 450/);
			startLine = Number(next);
		}
		assert.equal(seen.length, 3);
		assert.equal(seen.join(""), lines.join("\n"));
	} finally { runtime.dispose(); }
});

test("status reads what other sessions saved and says when statistics cannot be written", async () => {
	const runtime = createRuntime();
	const stats = (requests: number) => JSON.stringify({ version: 3, lifetime: { skills: 0, tools: 0, output: 0 }, cache: { requests } });
	try {
		await runtime.fire("session_start", {});
		writeFileSync(getStatsPath(), stats(1));
		await runtime.command();
		assert.match(runtime.notifications.at(-1)!, /cache lifetime: requests 1,/);
		writeFileSync(getStatsPath(), stats(7));
		await runtime.command();
		assert.match(runtime.notifications.at(-1)!, /cache lifetime: requests 7,/);
		assert.doesNotMatch(runtime.notifications.at(-1)!, /not saved/);
		writeFileSync(`${getStatsPath()}.lock`, "unreadable owner");
		await runtime.fire("message_end", { message: { role: "assistant", responseId: "one", usage: { input: 1, output: 1 } } });
		await runtime.command();
		assert.match(runtime.notifications.at(-1)!, /requests 8,/);
		assert.match(runtime.notifications.at(-1)!, /not saved: .*stats\.json\.lock/);
		rmSync(`${getStatsPath()}.lock`);
		writeFileSync(getStatsPath(), "{");
		await runtime.command();
		assert.match(runtime.notifications.at(-1)!, /statistics:/);
		writeFileSync(getStatsPath(), stats(9));
		await runtime.command();
		assert.match(runtime.notifications.at(-1)!, /requests 10,/);
		writeFileSync(getStatsPath(), "{");
		await runtime.command();
		assert.match(runtime.notifications.at(-1)!, /statistics:/, "nothing is pending, but the file cannot be read");
		writeFileSync(getStatsPath(), stats(9));
		await runtime.command();
		assert.doesNotMatch(runtime.notifications.at(-1)!, /statistics:/, "a repaired file needs no warning");
	} finally { runtime.dispose(); }
});

test("a skill counts once for each message that names it, when Pi delivers the message", async () => {
	const skills = [modelSkill("typescript"), modelSkill("database")];
	const runtime = createRuntime({ skills });
	const user = (content: string) => ({ role: "user", content, timestamp: 1 });
	const counts = async () => {
		await runtime.command();
		if (!existsSync(getGlobalUsagePath())) return {};
		const stored = JSON.parse(readFileSync(getGlobalUsagePath(), "utf8")).skills as Record<string, { count: number }>;
		return Object.fromEntries(Object.entries(stored).map(([name, { count }]) => [name, count]));
	};
	try {
		await runtime.fire("session_start", {});
		await runtime.fire("before_agent_start", { messageType: "custom", systemPromptOptions: { sections: {}, skills } });
		await runtime.fire("context_with_system", { messages: [user("Use typescript here")] });
		assert.deepEqual(await counts(), {}, "history replayed by a reopened, moved or compacted session is not new");
		for (const text of ["Use database", "Use typescript, only typescript", "Use typescript, only typescript"]) await runtime.fire("message_end", { message: user(text) });
		assert.deepEqual(await counts(), { database: 1, typescript: 2 }, "repeating a request is new evidence");
		process.env.PI_SKILL_OPTIMIZER_DISABLE = "true";
		await runtime.fire("message_end", { message: user("Use database") });
		delete process.env.PI_SKILL_OPTIMIZER_DISABLE;
		assert.equal((await counts()).database, 1);
	} finally { runtime.dispose(); }
});

test("history artifact handles stay retrievable across repeated contexts at the admission cap", async () => {
	const runtime = createRuntime();
	try {
		const firstMessages = Array.from({ length: 128 }, (_, index) => {
			const text = `ordinary result ${index} `.repeat(350);
			return [
				{ role: "toolResult", toolCallId: `first-${index}`, content: [{ type: "text", text }] },
				{ role: "toolResult", toolCallId: `duplicate-${index}`, content: [{ type: "text", text }] },
			];
		}).flat();
		const firstOutput = await runtime.fire("context_with_system", { messages: firstMessages });
		const firstView = (firstOutput[0] as { messages: Array<{ content: unknown }> }).messages;
		const firstText = (firstMessages[0] as { content: Array<{ text: string }> }).content[0]!.text;
		const reference = (firstView[1]?.content as Array<{ text: string }>)[0]?.text ?? "";
		const handle = reference.match(/same-as=(htr:[A-Za-z0-9_-]{43})/)?.[1];
		assert.ok(handle, "first admitted duplicate should receive a recovery handle");

		const overflowText = "ordinary result number 129 ".repeat(350);
		const overflowPair = [
			{ role: "toolResult", toolCallId: "overflow-first", content: [{ type: "text", text: overflowText }] },
			{ role: "toolResult", toolCallId: "overflow-duplicate", content: [{ type: "text", text: overflowText }] },
		];
		const repeatedOutput = await runtime.fire("context_with_system", { messages: [...firstView, ...overflowPair] });
		assert.deepEqual(repeatedOutput, [undefined], "a 129th artifact must remain literal at the session cap");

		const recovered = await executeTool(runtime, "retrieve_output", { id: handle });
		assert.equal((recovered as { content: Array<{ text: string }> }).content[0]?.text, firstText);
	} finally {
		runtime.dispose();
	}
});

test("the text-page resolver never replaces multiple original blocks with an ambiguous joined handle", async () => {
	const runtime = createRuntime();
	try {
		const content = [{ type: "text", text: "a".repeat(4096) + "\r" }, { type: "text", text: "end" }];
		const messages = ["a", "b"].map(toolCallId => ({ role: "toolResult", toolCallId, toolName: "read", content }));
		assert.deepEqual(await runtime.fire("context_with_system", { messages }), [undefined]);
	} finally { runtime.dispose(); }
});

test("retrieve_output pages a giant line with separate continuation instructions and verbatim text", async () => {
	const runtime = createRuntime();
	try {
		const text = "abc😀".repeat(15000) + "\r\nend";
		const messages = ["a", "b"].map(toolCallId => ({
			role: "toolResult", toolCallId, toolName: "report", content: [{ type: "text", text }],
		}));
		const [view] = await runtime.fire("context_with_system", { messages }) as { messages: typeof messages }[];
		const id = view.messages[1].content[0].text.match(/same-as=(htr:[A-Za-z0-9_-]{43})/)?.[1];
		assert.ok(id);
		let startChar = 0;
		let result = "";
		do {
			const page = await executeTool(runtime, "retrieve_output", { id, startChar }) as {
				content: { text: string }[]; details: { nextChar?: number };
			};
			assert.ok(Buffer.byteLength(page.content[0].text) <= 32768);
			result += page.content[0].text;
			if (page.details.nextChar === undefined) break;
			assert.equal(page.details.nextChar, result.length);
			assert.ok(page.details.nextChar > startChar);
			startChar = page.details.nextChar;
			assert.ok(page.content[1]?.text.includes(`startChar=${startChar}`));
		} while (result.length < text.length);
		assert.equal(result, text);
	} finally { runtime.dispose(); }
});

test("nested Pi codemode tool results remain exact and do not accrue output savings", async () => {
	const runtime = createRuntime({
		config: {
			outputMode: "smart",
			outputMaxLines: 1,
			outputMaxBytes: 128,
			outputMinSavingsBytes: 1,
			outputMinSavingsRatio: 0,
		},
	});
	try {
		await beforePrompt(runtime, "Inspect the JSON data without changing its structure.");
		const text = JSON.stringify(Array.from({ length: 1_000 }, (_, id) => ({ id, value: "ordinary payload ".repeat(6) })));
		const statusBefore = runtime.statuses.at(-1);
		const results = await runtime.fire("tool_result", {
			toolName: "read",
			toolCallId: "nested-read-call",
			parentToolCallId: "codemode-parent-call",
			input: { path: "payload.json" },
			content: [{ type: "text", text }],
			details: {},
			isError: false,
		});
		assert.deepEqual(results, [undefined], "nested programmatic result must not be rewritten");
		assert.equal(runtime.statuses.at(-1), statusBefore, "nested output must not increase reported savings");
	} finally {
		runtime.dispose();
	}
});

test("output recovery keeps Pi structured results and respects native truncation and resolver revocation", async () => {
	const runtime = createRuntime({ config: {
		outputMode: "smart", outputMaxLines: 1, outputMaxBytes: 128,
		outputMinSavingsBytes: 1, outputMinSavingsRatio: 0,
	} });
	try {
		const text = Array.from({ length: 400 }, (_, index) => `ordinary source row ${index}`).join("\r");
		const event = {
			toolName: "report", toolCallId: "report-1", input: {}, isError: false,
			content: [{ type: "text", text }], structuredContent: { count: 400 },
		};
		const [changed] = await runtime.fire("tool_result", event);
		const reduction = changed as { content: Array<{ text: string }>; structuredContent: unknown };
		assert.strictEqual(reduction.structuredContent, event.structuredContent);
		const id = reduction.content[0]?.text.match(/full=(sko:[A-Za-z0-9_-]{43})/)?.[1];
		assert.ok(id);
		const recovered = await executeTool(runtime, "retrieve_output", { id, lineCount: 400 });
		assert.equal((recovered as { content: Array<{ text: string }> }).content[0]?.text, text);
		assert.deepEqual(await runtime.fire("tool_result", { ...event, details: { fullOutputPath: "native.log" } }), [undefined]);
		assert.deepEqual(await runtime.fire("tool_result", { ...event, details: { truncation: { truncated: true } } }), [undefined]);

		const result = { role: "toolResult", ...event };
		const recovery = { ...result, toolName: "retrieve_output" };
		assert.deepEqual(await runtime.fire("context_with_system", { messages: [result, recovery] }), [undefined]);
		runtime.activeTools.delete("retrieve_output");
		assert.deepEqual(await runtime.fire("tool_result", event), [undefined]);
		assert.deepEqual(await runtime.fire("context_with_system", { messages: [result, result] }), [undefined]);
	} finally {
		runtime.dispose();
	}
});

test("native custom wake keeps human intent and fails open without routing from custom content", async () => {
	const runtime = createRuntime({
		config: {
			toolPrefetchMax: 1,
			outputMode: "extract",
			outputModel: "test/extract",
			outputExtractMinBytes: 1,
			outputMaxLines: 1,
			outputMaxBytes: 1,
			outputMinSavingsBytes: 1,
			outputMinSavingsRatio: 0,
		},
		initialTools: [
			{ name: "read", description: "Read a file." },
			{ name: "database_query", description: "Query PostgreSQL database migrations and rollback state." },
			{ name: "browser_accessibility", description: "Run Playwright browser accessibility tests." },
		],
		initialActive: ["read", "database_query", "browser_accessibility"],
	});
	const extractionRequests: string[] = [];
	Object.assign(runtime.ctx, {
		modelRegistry: {
			find: () => ({}),
			async complete(_model: unknown, request: { messages: Array<{ content: Array<{ text: string }> }> }) {
				extractionRequests.push(request.messages[0]?.content[0]?.text ?? "");
				return { content: [{ type: "text", text: "" }], usage: {} };
			},
		},
	});
	try {
		await beforePrompt(runtime, "Review the PostgreSQL migration rollback.");
		assert.ok(runtime.activeTools.has("database_query"));
		assert.ok(!runtime.activeTools.has("browser_accessibility"));

		await runtime.fire("before_agent_start", {
			messageType: "custom",
			prompt: "Run Playwright browser accessibility tests.",
			message: {
				role: "custom",
				customType: "optimizer-wake",
				content: [{ type: "text", text: "Run Playwright browser accessibility tests." }],
			},
			systemPromptOptions: { sections: {}, skills: [] },
		});
		assert.ok(!runtime.notifications.some((text) => text.includes("AUTO prefetch failed open")));
		assert.ok(runtime.activeTools.has("read"));
		assert.ok(runtime.activeTools.has("database_query"));
		assert.ok(runtime.activeTools.has("browser_accessibility"), "missing human input should fail open, not select from custom content");
		assert.ok(runtime.activeTools.has("optimizer_tool_search"));

		await runtime.fire("tool_result", {
			toolName: "read",
			toolCallId: "read-call",
			input: { command: "npm run check" },
			content: [{ type: "text", text: Array.from({ length: 20 }, (_, index) => `output row ${index}`).join("\n") }],
			details: {},
			isError: false,
		});
		assert.equal(extractionRequests.length, 1);
		assert.match(extractionRequests[0] ?? "", /REQUEST:\nReview the PostgreSQL migration rollback\./);
		assert.doesNotMatch(extractionRequests[0] ?? "", /Run Playwright browser accessibility tests/);
	} finally {
		runtime.dispose();
	}
});

for (const cancellation of ["abort", "session_start", "session_shutdown"] as const) {
test(`output extraction releases on ${cancellation} and ignores a late provider response`, async () => {
	const runtime = createRuntime({ config: {
		outputMode: "extract", outputModel: "test/extract", outputExtractMinBytes: 1,
		outputMaxLines: 1, outputMaxBytes: 256, outputMinSavingsBytes: 1, outputMinSavingsRatio: 0,
	} });
	const controller = new AbortController();
	let resolveResponse!: (response: unknown) => void;
	let receivedSignal: AbortSignal | undefined;
	const response = new Promise((resolve) => { resolveResponse = resolve; });
	Object.assign(runtime.ctx, {
		signal: controller.signal,
		modelRegistry: {
			find: () => ({}),
			complete(_model: unknown, _request: unknown, options?: { signal?: AbortSignal }) {
				receivedSignal = options?.signal;
				return response;
			},
		},
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await beforePrompt(runtime, "Review the command output.");
		const pending = runtime.fire("tool_result", {
			toolName: "read", toolCallId: "cancelled-extraction", input: {}, isError: false,
			content: [{ type: "text", text: "ordinary output row\n".repeat(100) }],
		});
		if (cancellation === "abort") controller.abort();
		else await runtime.fire(cancellation, {});
		const result = await Promise.race([
			pending,
			new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("extraction ignored cancellation")), 1000); }),
		]);
		assert.deepEqual(result, [undefined], "cancelled work must keep the original result");
		assert.equal(receivedSignal?.aborted, true, "forward cancellation to the provider as well");
		const statuses = [...runtime.statuses];
		resolveResponse({ content: [{ type: "text", text: "ordinary output row" }], usage: { input: 10 } });
		await new Promise(setImmediate);
		assert.deepEqual(runtime.statuses, statuses, "late completion cannot refresh session state");
		await runtime.command("status");
		assert.match(runtime.notifications.at(-1)!, /saved session:\s+0 chars/);
		assert.match(runtime.notifications.at(-1)!, /cache lifetime: requests 0/);
	} finally {
		if (timer) clearTimeout(timer);
		resolveResponse({ content: [], usage: {} });
		runtime.dispose();
	}
});
}

test("revoked workspace trust stops extraction before another output block goes to a project-selected model", async () => {
	const runtime = createRuntime();
	try {
		const dir = join(runtime.cwd, ".pi", "skill-optimizer");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "config.json"), JSON.stringify({ outputMode: "extract", outputModel: "test/extract",
			outputExtractMinBytes: 1, outputMaxLines: 1, outputMaxBytes: 256 }));
		let calls = 0;
		Object.assign(runtime.ctx, { modelRegistry: {
			find: () => ({}),
			async complete() {
				calls++;
				runtime.ctx.isProjectTrusted = () => false;
				return { content: [{ type: "text", text: "ordinary output" }] };
			},
		} });
		await beforePrompt(runtime, "Read the report.");
		const block = { type: "text", text: "ordinary output\n".repeat(100) };
		const result = await runtime.fire("tool_result", { toolName: "read", toolCallId: "multi",
			input: {}, isError: false, content: [block, block] });
		assert.equal(calls, 1);
		assert.deepEqual(result, [undefined]);
	} finally { runtime.dispose(); }
});

test("unchanged tool results do not create a zero-delta statistics file", async () => {
	const runtime = createRuntime();
	try {
		await beforePrompt(runtime, "Read a small file.");
		await runtime.fire("tool_result", {
			toolName: "read", toolCallId: "small-read", input: {}, isError: false,
			content: [{ type: "text", text: "a small unchanged result" }],
		});
		await runtime.fire("session_shutdown", {});
		assert.equal(existsSync(getStatsPath()), false);
	} finally {
		runtime.dispose();
	}
});

test("inactive deferred tools stay deferred until search and remain active afterward", async () => {
	const runtime = createRuntime({
		config: { toolPrefetchMax: 1 },
		initialTools: [
			{ name: "read", description: "Read files.", exposure: "direct" },
			{ name: "tool_search", description: "Pi built-in tool search." },
			{ name: "issue_tracker_find", description: "Find issue tracker tickets.", exposure: "deferred" },
			{ name: "issue_tracker_update", description: "Update issue tracker tickets.", exposure: "codemode" },
			{ name: "host_disabled", description: "Find issue tracker tickets.", exposure: "direct" },
			{ name: "host_hidden", description: "Find issue tracker tickets.", exposure: "hidden" },
		],
		initialActive: ["read"],
	});
	try {
		await beforePrompt(runtime, "");
		assert.deepEqual([...runtime.activeTools].sort(), ["read", "retrieve_output", "skill_search", "optimizer_tool_search"].sort());
		assert.ok(!runtime.activeTools.has("tool_search"), "initially inactive Pi builtin tool_search was activated");
		await assert.rejects(executeTool(runtime, "optimizer_tool_search", { query: "   " }), /query must not be empty/);
		const unrelated = await executeTool(runtime, "optimizer_tool_search", { query: "meteorological forecast" });
		const unrelatedPage = JSON.parse((unrelated as { content: Array<{ text: string }> }).content[0].text) as {
			activated: string[];
		};
		assert.deepEqual(unrelatedPage.activated, [], "fallback results must not activate unrelated deferred tools");
		assert.ok(!runtime.activeTools.has("issue_tracker_find"));
		assert.ok(!runtime.activeTools.has("issue_tracker_update"));

		const first = await executeTool(runtime, "optimizer_tool_search", { query: "issue tracker tickets", pageSize: 1 });
		const firstPage = JSON.parse((first as { content: Array<{ text: string }> }).content[0].text) as {
			results: Array<{ name: string }>;
			activated: string[];
			nextCursor?: string;
		};
		assert.equal(firstPage.results.length, 1);
		assert.deepEqual(firstPage.activated, [firstPage.results[0].name]);
		assert.ok(firstPage.nextCursor);
		assert.ok(!runtime.activeTools.has("host_disabled"));
		assert.ok(!runtime.activeTools.has("host_hidden"));

		const second = await executeTool(runtime, "optimizer_tool_search", {
			query: "issue tracker tickets", cursor: firstPage.nextCursor, pageSize: 1,
		});
		const secondPage = JSON.parse((second as { content: Array<{ text: string }> }).content[0].text) as {
			results: Array<{ name: string }>;
			activated: string[];
		};
		assert.equal(secondPage.results.length, 1);
		assert.notEqual(secondPage.results[0].name, firstPage.results[0].name);
		assert.deepEqual(secondPage.activated, [secondPage.results[0].name]);
		for (const name of ["issue_tracker_find", "issue_tracker_update"]) {
			assert.ok(runtime.activeTools.has(name), `${name} was not activated by optimizer_tool_search`);
		}

		await beforePrompt(runtime, "Review the issue tracker tickets.");
		for (const name of ["issue_tracker_find", "issue_tracker_update"]) {
			assert.ok(runtime.activeTools.has(name), `${name} was not retained after replanning`);
		}
		assert.ok(!runtime.activeTools.has("host_disabled"));
		assert.ok(!runtime.activeTools.has("host_hidden"));
		runtime.setHostToolExposure("issue_tracker_find", "hidden");
		await assert.rejects(executeTool(runtime, "optimizer_tool_search", {
			query: "issue tracker tickets", cursor: firstPage.nextCursor, pageSize: 1,
		}), /Invalid tool discovery cursor/);
		await beforePrompt(runtime, "Find issue tracker tickets.");
		assert.ok(!runtime.activeTools.has("issue_tracker_find"), "withdrawn tool was reactivated");
		const afterWithdrawal = await executeTool(runtime, "optimizer_tool_search", { query: "issue tracker tickets" });
		const afterWithdrawalPage = JSON.parse((afterWithdrawal as { content: Array<{ text: string }> }).content[0].text) as {
			results: Array<{ name: string }>;
		};
		assert.ok(!afterWithdrawalPage.results.some((tool) => tool.name === "issue_tracker_find"));
	} finally {
		runtime.dispose();
	}
});

test("configured alwaysTools activates inactive searchable tools within host selection", async () => {
	const runtime = createRuntime({
		config: { alwaysTools: ["issue_tracker_find", "issue_tracker_update", "host_disabled", "host_hidden"] },
		initialTools: [
			{ name: "read", description: "Read files.", exposure: "direct" },
			{ name: "issue_tracker_find", description: "Find issue tracker tickets.", exposure: "deferred" },
			{ name: "issue_tracker_update", description: "Update issue tracker tickets.", exposure: "codemode" },
			{ name: "host_disabled", description: "Host-disabled direct tool.", exposure: "direct" },
			{ name: "host_hidden", description: "Find private issue tracker tickets.", exposure: "hidden" },
		],
		initialActive: ["read"],
	});
	try {
		await beforePrompt(runtime, "Unrelated prompt with no tool match.");
		assert.ok(runtime.activeTools.has("issue_tracker_find"), "configured deferred tool was not activated");
		assert.ok(runtime.activeTools.has("issue_tracker_update"), "configured codemode tool was not activated");
		assert.ok(!runtime.activeTools.has("host_disabled"), "configured inactive direct tool must respect host selection");
		assert.ok(!runtime.activeTools.has("host_hidden"), "configured hidden tool must remain excluded");
	} finally {
		runtime.dispose();
	}
});

test("optimizer leaves the MCP declaration boundary to Pi and preserves active codemode call targets", async () => {
	const runtime = createRuntime({
		config: { toolPrefetchMax: 1, alwaysTools: ["mcp__documents__bad_schema"] },
		initialTools: [
			{ name: "codemode", description: "Run JavaScript that calls tools" },
			{ name: "catalog_report", description: "List catalog report entries" },
			{ name: "tickets_find", description: "Find issue tracker tickets" },
			{ name: "mcp__documents__bad_schema", description: "Find issue tracker tickets", exposure: "deferred" },
		],
		initialActive: ["codemode", "catalog_report", "tickets_find"],
	});
	try {
		await beforePrompt(runtime, "Find issue tracker tickets.");
		assert.ok(runtime.activeTools.has("codemode"));
		assert.ok(runtime.activeTools.has("catalog_report"));
		const result = await executeTool(runtime, "optimizer_tool_search", { query: "Find issue tracker tickets" });
		const page = JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text) as { results: Array<{ name: string }> };
		assert.ok(!page.results.some(({ name }) => name === "mcp__documents__bad_schema"));
		runtime.activeTools.delete("codemode");
		await beforePrompt(runtime, "Find issue tracker tickets.");
		assert.ok(!runtime.activeTools.has("codemode"));
		assert.ok(!runtime.activeTools.has("mcp__documents__bad_schema"));
	} finally {
		runtime.dispose();
	}
});

test("late active direct tools enter the next catalog and remain active", async () => {
	const runtime = createRuntime({
		config: { toolPrefetchMax: 1 },
		initialTools: [
			{ name: "read", description: "Read files.", exposure: "direct" },
			{ name: "database_query", description: "Query PostgreSQL database migrations.", exposure: "direct" },
		],
		initialActive: ["read", "database_query"],
	});
	try {
		await beforePrompt(runtime, "Review PostgreSQL database migrations.");
		runtime.addHostTool({
			name: "late_direct_report",
			description: "Generate a report from the newly connected service.",
			exposure: "direct",
		});

		await beforePrompt(runtime, "Review PostgreSQL database migrations.");
		assert.ok(runtime.activeTools.has("late_direct_report"), "late active direct tool was removed on replanning");

		const result = await executeTool(runtime, "optimizer_tool_search", { query: "newly connected service report" });
		const page = JSON.parse((result as { content: Array<{ text: string }> }).content[0].text) as {
			results: Array<{ name: string }>;
		};
		assert.ok(page.results.some((tool) => tool.name === "late_direct_report"), "late tool was missing from the search catalog");
	} finally {
		runtime.dispose();
	}
});

test("tools activated by Pi's built-in search survive later optimizer replanning", async () => {
	const runtime = createRuntime({
		config: { toolPrefetchMax: 1 },
		initialTools: [
			{ name: "read", description: "Read files.", exposure: "direct" },
			{ name: "database_query", description: "Query PostgreSQL database migrations.", exposure: "direct" },
			{ name: "issue_tracker_find", description: "Find issue tracker tickets.", exposure: "deferred" },
		],
		initialActive: ["read", "database_query"],
	});
	try {
		await beforePrompt(runtime, "Review PostgreSQL database migrations.");
		assert.ok(!runtime.activeTools.has("issue_tracker_find"));
		runtime.activeTools.add("issue_tracker_find");
		await beforePrompt(runtime, "Review PostgreSQL database migrations.");
		assert.ok(runtime.activeTools.has("issue_tracker_find"), "Pi-activated tool was discarded by optimizer replanning");
	} finally {
		runtime.dispose();
	}
});

test("tool configuration refreshes per human turn and disable restores only the original allowed set", async () => {
	const runtime = createRuntime({
		config: { toolPrefetchMax: 1, alwaysTools: [] },
		initialTools: [
			{ name: "read", description: "Read a file." },
			{ name: "database_query", description: "Query PostgreSQL database migrations." },
			{ name: "browser_accessibility", description: "Run Playwright browser accessibility tests." },
			{ name: "admin_console", description: "Manage administrator accounts and permissions." },
		],
		initialActive: ["read", "database_query", "browser_accessibility"],
	});
	try {
		await beforePrompt(runtime, "Review the PostgreSQL migration.");
		assert.ok(!runtime.activeTools.has("browser_accessibility"));

		runtime.writeConfig({ toolPrefetchMax: 1, alwaysTools: ["browser_accessibility"] });
		await beforePrompt(runtime, "Review the PostgreSQL migration.");
		assert.ok(runtime.activeTools.has("browser_accessibility"));

		runtime.writeConfig({ toolPrefetchMax: 1, alwaysTools: [] });
		await beforePrompt(runtime, "Review the PostgreSQL migration.");
		assert.ok(runtime.activeTools.has("browser_accessibility"), "the model has already seen it");

		process.env.PI_SKILL_OPTIMIZER_DISABLE = "true";
		await beforePrompt(runtime, "Do not change the active tool policy.");
		assert.ok(runtime.activeTools.has("read"));
		assert.ok(runtime.activeTools.has("database_query"));
		assert.ok(runtime.activeTools.has("browser_accessibility"));
		assert.ok(!runtime.activeTools.has("admin_console"));
	} finally {
		runtime.dispose();
	}
});

test("a disabled run cannot retrieve skills left in the previous run's registry", async () => {
	const runtime = createRuntime();
	try {
		const filePath = join(runtime.cwd, "SKILL.md");
		writeFileSync(filePath, "Original role instructions.");
		const skill = { name: "previous-role", description: "Earlier guidance", baseDir: runtime.cwd, filePath };
		await runtime.fire("before_agent_start", { prompt: "first", systemPromptOptions: { sections: {}, skills: [skill] } });
		await executeTool(runtime, "skill_search", { action: "load", name: skill.name });
		process.env.PI_SKILL_OPTIMIZER_DISABLE = "true";
		await runtime.fire("before_agent_start", { prompt: "new role", systemPromptOptions: { sections: {}, skills: [] } });
		await assert.rejects(executeTool(runtime, "skill_search", { action: "load", name: skill.name }), /not initialized|Unknown skill/);
	} finally { runtime.dispose(); }
});

test("skill search hides configured exclusions while exact explicit loading still works", async () => {
	const runtime = createRuntime({ config: { excludeSkills: ["hidden-skill"] } });
	try {
		const hiddenDir = join(runtime.root, "skills", "hidden-skill");
		mkdirSync(hiddenDir, { recursive: true });
		const hiddenPath = join(hiddenDir, "SKILL.md");
		writeFileSync(hiddenPath, "Exact hidden skill instructions.", "utf8");
		const skills = [
			{
				name: "hidden-skill",
				description: "Use when handling secret credential recovery requests.",
				filePath: hiddenPath,
				baseDir: hiddenDir,
				disableModelInvocation: false,
			},
			{
				name: "visible-skill",
				description: "Use when reviewing public API compatibility and versioning.",
				filePath: hiddenPath,
				baseDir: hiddenDir,
				disableModelInvocation: false,
			},
		] as unknown as Skill[];
		await runtime.fire("before_agent_start", {
			prompt: "Find secret credential recovery guidance.",
			systemPromptOptions: { sections: {}, skills },
		});

		const search = await executeTool(runtime, "skill_search", {
			action: "search",
			query: "secret credential recovery",
		});
		const searchText = (search as { content: Array<{ text: string }> }).content[0].text;
		assert.ok(!searchText.includes("hidden-skill"));

		const loaded = await executeTool(runtime, "skill_search", {
			action: "load",
			name: "hidden-skill",
		});
		assert.equal((loaded as { content: Array<{ text: string }> }).content[0].text, "Exact hidden skill instructions.");
	} finally {
		runtime.dispose();
	}
});

test("all runtime tool errors throw and protected tool results remain verbatim", async () => {
	const runtime = createRuntime({
		initialTools: [
			{ name: "read", description: "Read a file." },
			{ name: "database_query", description: "Query PostgreSQL database migrations." },
		],
		initialActive: ["read", "database_query"],
	});
	try {
		await beforePrompt(runtime, "Review the PostgreSQL migration.");
		await assert.rejects(
			executeTool(runtime, "skill_search", { action: "typo", name: "missing-skill" }),
			/Unknown skill_search action/,
		);
		await assert.rejects(
			executeTool(runtime, "skill_search", { action: "load", name: "missing-skill" }),
			/Unknown skill name: missing-skill/,
		);
		await assert.rejects(
			executeTool(runtime, "optimizer_tool_search", { query: "PostgreSQL", cursor: "invalid" }),
			/Invalid tool discovery cursor/,
		);
		await assert.rejects(
			executeTool(runtime, "retrieve_output", { id: "sko:invalid" }),
			/Unknown or expired output handle/,
		);

		const largeOutput = Array.from({ length: 900 }, (_, index) => `ordinary output row ${index}`).join("\n");
		for (const toolName of ["skill_search", "optimizer_tool_search", "tool_search", "retrieve_output"]) {
			const results = await runtime.fire("tool_result", {
				toolName,
				toolCallId: `${toolName}-call`,
				input: {},
				content: [{ type: "text", text: largeOutput }],
				details: {},
				isError: false,
			});
			assert.equal(results[0], undefined, `${toolName} result was rewritten`);
		}
	} finally {
		runtime.dispose();
	}
});

test("init notice is informational, UI-only, and emitted once per readiness state", async () => {
	const skill = modelSkill();
	const runtime = createRuntime({ skills: [skill] });
	try {
		const event = { prompt: "Review the TypeScript change.", systemPromptOptions: { sections: {}, skills: [skill] } };
		assert.deepEqual(await runtime.fire("before_agent_start", event), [undefined]);
		assert.deepEqual(await runtime.fire("before_agent_start", event), [undefined]);
		assert.deepEqual(runtime.notifications.filter((message) => message === INIT_NOTICE), [INIT_NOTICE]);
		assert.equal(runtime.entries.length, 1);
		assert.equal(runtime.entries[0]?.customType, "skill-optimizer-init-readiness");
		assert.deepEqual(Object.keys(runtime.entries[0]?.data as object).sort(), ["key", "schema"]);
	} finally {
		runtime.dispose();
	}
});

test("init notice is suppressed without UI, with no skills, when disabled, and for provider mismatch", async () => {
	const cases: Array<{ options: RuntimeOptions; disabled?: boolean }> = [
		{ options: { skills: [modelSkill()], hasUI: false } },
		{ options: {} },
		{ options: { skills: [modelSkill()] }, disabled: true },
		{ options: { config: { providers: ["allowed"] }, skills: [modelSkill()] } },
	];
	for (const item of cases) {
		const runtime = createRuntime(item.options);
		try {
			if (item.disabled) process.env.PI_SKILL_OPTIMIZER_DISABLE = "true";
			await runtime.fire("before_agent_start", {
				prompt: "Review the TypeScript change.", systemPromptOptions: { sections: {}, skills: item.options.skills ?? [] },
			});
			assert.ok(!runtime.notifications.includes(INIT_NOTICE));
			assert.equal(runtime.entries.length, 0);
		} finally {
			runtime.dispose();
		}
	}
});

test("init notice suppression survives extension reload and session resume", async () => {
	const skill = modelSkill();
	const runtime = createRuntime({ skills: [skill] });
	const event = { prompt: "Review TypeScript.", systemPromptOptions: { sections: {}, skills: [skill] } };
	try {
		await runtime.fire("before_agent_start", event);
		runtime.reload();
		await runtime.fire("session_start", {});
		await runtime.fire("before_agent_start", event);
		assert.equal(runtime.notifications.filter((message) => message === INIT_NOTICE).length, 1);
		assert.equal(runtime.entries.length, 1);
	} finally {
		runtime.dispose();
	}
});

test("manual and current profiles do not nag; old and partial generated profiles do", async () => {
	const skill = modelSkill();
	const cases = [
		{ profile: { critical: [skill.name] }, expected: "manual profile", notice: false },
		{ profile: { initVersion: INIT_PROFILE_VERSION, skillHashes: { [skill.name]: hashSkill(skill.name, skill.description) }, catalog: { version: 1, cards: { [skill.name]: { summary: "Review TypeScript changes.", tags: ["review"], sourceHash: hashSkill(skill.name, skill.description) } } } }, expected: "current", notice: false },
		{ profile: { initVersion: INIT_PROFILE_VERSION - 1, skillHashes: {} }, expected: "generated profile is outdated", notice: true },
		{ profile: { initVersion: INIT_PROFILE_VERSION, skillHashes: {} }, expected: "generated profile is incomplete", notice: true },
	];
	for (const item of cases) {
		const runtime = createRuntime({ skills: [skill] });
		try {
			writeFileSync(getProfilePaths(runtime.cwd).global, JSON.stringify(item.profile));
			await runtime.fire("before_agent_start", { prompt: "Review TypeScript.", systemPromptOptions: { sections: {}, skills: [skill] } });
			assert.equal(runtime.notifications.includes(INIT_NOTICE), item.notice);
			await runtime.command();
			assert.ok(runtime.notifications.at(-1)?.includes(`init readiness: ${item.expected}`));
		} finally {
			runtime.dispose();
		}
	}
});

test("unreadable profiles are reported as unavailable, not as missing init", async () => {
	const skill = modelSkill();
	const runtime = createRuntime({ skills: [skill] });
	try {
		writeFileSync(getProfilePaths(runtime.cwd).global, "{invalid JSON");
		await runtime.fire("before_agent_start", { prompt: "Review TypeScript.", systemPromptOptions: { sections: {}, skills: [skill] } });
		assert.ok(!runtime.notifications.includes(INIT_NOTICE));
		await runtime.command();
		assert.ok(runtime.notifications.at(-1)?.includes("init readiness: unavailable"));
	} finally {
		runtime.dispose();
	}
});

test("an unavailable profile never prunes usage with a fallback protection list", async () => {
	const skill = modelSkill("visible");
	const runtime = createRuntime({ skills: [skill] });
	try {
		const critical = { count: 1, lastUsed: 1 };
		writeFileSync(getGlobalUsagePath(), JSON.stringify({ version: 1, skills: { critical } }));
		writeFileSync(getProfilePaths(runtime.cwd).global, "{");
		await runtime.fire("before_agent_start", { prompt: "visible", systemPromptOptions: { sections: {}, skills: [skill] } });
		await runtime.fire("message_end", { message: { role: "user", content: "Use visible" } });
		await runtime.command();
		const stored = JSON.parse(readFileSync(getGlobalUsagePath(), "utf8")).skills;
		assert.deepEqual(stored.critical, critical);
		assert.equal(stored.visible.count, 1);
	} finally { runtime.dispose(); }
});

test("unreadable usage neither masks a valid catalog nor rewrites the broken history", async () => {
	const skills = Array.from({ length: 60 }, (_, i) => modelSkill("catalog-test-" + i));
	const runtime = createRuntime({ skills });
	try {
		const hashes = Object.fromEntries(skills.map(s => [s.name, hashSkill(s.name, s.description)]));
		writeFileSync(getProfilePaths(runtime.cwd).global, JSON.stringify({
			initVersion: INIT_PROFILE_VERSION, skillHashes: hashes, critical: [skills[0].name],
			catalog: { version: 1, cards: Object.fromEntries(skills.map(s => [
				s.name, { sourceHash: hashes[s.name], tags: ["testing"], summary: "Review tests." },
			])) },
		}));
		writeFileSync(getGlobalUsagePath(), "{");
		await runtime.fire("before_agent_start", { prompt: "Hello", systemPromptOptions: { sections: {}, skills } });
		const messages = [{ role: "system", sections: { skills: nativeCatalogBlocks(skills) } }];
		assert.match(skillSection(await runtime.fire("context_with_system", { messages })), /<skill_directory /);
		await runtime.command();
		assert.ok(runtime.notifications.some(m => m.includes("usage.json")));
		assert.match(runtime.notifications.at(-1)!, /init readiness: current/);
		assert.match(runtime.notifications.at(-1)!, /critical: +catalog-test-0/);
		assert.equal(readFileSync(getGlobalUsagePath(), "utf8"), "{");
	} finally { runtime.dispose(); }
});

test("the first context pass queues savings without writing on the provider request path", async () => {
	const skills = Array.from({ length: 24 }, (_, i) => modelSkill("guide-" + i));
	const runtime = createRuntime({ skills });
	try {
		await runtime.fire("before_agent_start", { prompt: "Hello", systemPromptOptions: { sections: {}, skills } });
		const messages = [{ role: "system", sections: { skills: nativeCatalogBlocks(skills) } }];
		assert.match(skillSection(await runtime.fire("context_with_system", { messages })), /skill_index/);
		assert.equal(existsSync(getStatsPath()), false);
		await runtime.fire("message_end", { message: { role: "assistant", usage: { input: 1, output: 1 } } });
		const stats = JSON.parse(readFileSync(getStatsPath(), "utf8"));
		assert.ok(stats.lifetime.skills > 0);
		assert.equal(stats.cache.requests, 1);
	} finally { runtime.dispose(); }
});

test("status refresh preserves pending skill usage when the usage flush is temporarily blocked", async () => {
	const skill = modelSkill();
	const runtime = createRuntime({ skills: [skill] });
	try {
		skill.filePath = join(runtime.root, "SKILL.md");
		skill.baseDir = runtime.root;
		writeFileSync(skill.filePath, "# TypeScript guidance");
		await runtime.fire("before_agent_start", { prompt: "Review TypeScript.", systemPromptOptions: { sections: {}, skills: [skill] } });
		await executeTool(runtime, "skill_search", { action: "load", name: skill.name });
		writeFileSync(`${getGlobalUsagePath()}.lock`, `${process.pid}:${Date.now()}:testlock`);
		await runtime.command();
		assert.ok(runtime.notifications.some((text) => text.includes("usage flush failed")));
		assert.ok(runtime.notifications.at(-1)?.includes("usage prior:    typescript"), "pending usage must survive the profile refresh");
	} finally {
		runtime.dispose();
	}
});

test("status command reports clear init readiness without changing the model prompt", async () => {
	const skill = modelSkill();
	const runtime = createRuntime({ skills: [skill] });
	try {
		const result = await runtime.fire("before_agent_start", {
			prompt: "Explain this function.",
			systemPromptOptions: { sections: {}, skills: [skill] },
		});
		assert.deepEqual(result, [undefined]);
		await runtime.command();
		assert.ok(runtime.notifications.at(-1)?.includes("init readiness: not initialized"));
	} finally {
		runtime.dispose();
	}
});

test("a focused tag query returns only the clear match first and preserves the entire bucket via cursor", async () => {
	const skills = ["invoice-export", "payroll", "ledger-import", "tax-calculator", "calendar"].map((name, i) => ({
		...modelSkill(name), description: i ? "Review ordinary business documents." : "Export invoices with balanced totals.",
	}));
	const runtime = createRuntime({ skills });
	try {
		writeFileSync(getProfilePaths(runtime.cwd).global, JSON.stringify({
			catalog: { version: 1, cards: Object.fromEntries(skills.map(({ name, description }) => [
				name, { summary: description, tags: ["office"], sourceHash: hashSkill(name, description) },
			])) },
		}));
		const query = "invoice-export";
		await runtime.fire("before_agent_start", { prompt: query, systemPromptOptions: { sections: {}, skills } });
		const browse = async (cursor?: string) => {
			const result = await executeTool(runtime, "skill_search", { action: "search", tags: ["office"], query, cursor }) as { content: Array<{ text: string }> };
			return JSON.parse(result.content[0].text);
		};
		const first = await browse();
		assert.equal(first.total, 5);
		assert.deepEqual(first.items.map((item: Skill) => item.name), ["invoice-export"]);
		assert.equal(first.rest, undefined);
		assert.ok(first.nextCursor);
		const tail = await browse(first.nextCursor);
		assert.equal(tail.items.length, 4);
		assert.ok(!tail.items.some((item: Skill) => item.name === "invoice-export"));
		assert.equal(tail.nextCursor, undefined);
	} finally { runtime.dispose(); }
});

test("a weak query does not promote unrelated skills into the requested topic", async () => {
	const skills = [
		{ ...modelSkill("calendar"), description: "Manage meetings." },
		{ ...modelSkill("cookbook"), description: "Review recipes." },
	];
	const runtime = createRuntime({ skills });
	try {
		writeFileSync(getProfilePaths(runtime.cwd).global, JSON.stringify({
			catalog: { version: 1, cards: Object.fromEntries(skills.map(({ name, description }, i) => [
				name, { summary: description, tags: [i ? "other" : "office"], sourceHash: hashSkill(name, description) },
			])) },
		}));
		const query = "Review tomorrow's meeting schedule";
		await runtime.fire("before_agent_start", { prompt: query, systemPromptOptions: { sections: {}, skills } });
		const browse = async (cursor?: string) => {
			const result = await executeTool(runtime, "skill_search", { action: "search", tags: ["office"], query, cursor }) as { content: Array<{ text: string }> };
			return JSON.parse(result.content[0].text);
		};
		const first = await browse();
		assert.equal(first.total, 2);
		assert.deepEqual(first.items.map((item: Skill) => item.name), ["calendar"]);
		assert.equal(first.browseOnly, true, "never present a fallback browse as verified relevance");
		assert.ok(first.nextCursor);
		assert.equal((await browse(first.nextCursor)).items[0].name, "cookbook");
	} finally { runtime.dispose(); }
});

test("catalog search never promotes a contextual-only companion as a lexical rescue", async () => {
	const skills = [
		{ ...modelSkill("database-migration"), description: "Plan database migrations." },
		{ ...modelSkill("architecture-method"), description: "Design module boundaries." },
	];
	const runtime = createRuntime({ skills });
	try {
		writeFileSync(getProfilePaths(runtime.cwd).global, JSON.stringify({
			activation: {
				"database-migration": { kind: "specialist", tasks: ["software-change"] },
				"architecture-method": { kind: "workflow", tasks: ["software-change"] },
			},
			catalog: { version: 1, cards: Object.fromEntries(skills.map(({ name, description }, index) => [
				name, { summary: description, tags: [index ? "architecture" : "data"], sourceHash: hashSkill(name, description) },
			])) },
		}));
		const query = "database migration";
		await runtime.fire("before_agent_start", { prompt: query, systemPromptOptions: { sections: {}, skills } });
		for (const filters of [{}, { tags: ["data"] }]) {
			const result = await executeTool(runtime, "skill_search", { action: "search", query, ...filters }) as { content: Array<{ text: string }> };
			const page = JSON.parse(result.content[0].text);
			assert.deepEqual(page.items.map(({ name }: { name: string }) => name), ["database-migration"]);
		}
	} finally { runtime.dispose(); }
});

test("tag browsing exposes method skills, exact loads and stale unclassified cards through the real tool", async () => {
	const skill = modelSkill();
	const stale = { ...skill, name: "stale-guidance", description: "The source description has changed." };
	const runtime = createRuntime({ skills: [skill, stale] });
	try {
		skill.filePath = join(runtime.root, "SKILL.md");
		skill.baseDir = runtime.root;
		writeFileSync(skill.filePath, "# Exact instructions\r\nUse trustworthy assertions.\r\n");
		writeFileSync(getProfilePaths(runtime.cwd).global, JSON.stringify({
			critical: [], queries: {}, clusters: {}, negativeHints: {}, catalog: {
				version: 1, cards: {
					[skill.name]: { summary: "Design independent modules before implementing changes.", tags: ["architecture"], sourceHash: hashSkill(skill.name, skill.description) },
					[stale.name]: { summary: "Outdated generated guidance.", tags: ["architecture"], sourceHash: hashSkill(stale.name, "old description") },
				},
			},
		}));
		await runtime.fire("before_agent_start", { prompt: "Separiamo dominio e storage", systemPromptOptions: { sections: {}, skills: [skill, stale] } });
		const searched = await executeTool(runtime, "skill_search", { action: "search", tags: ["architecture"] }) as { content: Array<{ text: string }> };
		const page = JSON.parse(searched.content[0].text);
		assert.deepEqual(page.items.map((item: { name: string }) => item.name), [skill.name]);
		for (const query of ["نراجع حدود النظام", "設計を見直してください"]) {
			const multilingual = await executeTool(runtime, "skill_search", { action: "search", tags: ["architecture"], query }) as { content: Array<{ text: string }> };
			assert.deepEqual(JSON.parse(multilingual.content[0].text).items.map((item: { name: string }) => item.name), [skill.name], "query may order but must not veto an explicitly selected semantic tag");
			const noTags = await executeTool(runtime, "skill_search", { action: "search", query }) as { content: Array<{ text: string }> };
			assert.deepEqual(JSON.parse(noTags.content[0].text).items, [], "query-only search still abstains without lexical signal");
		}
		const unclassified = await executeTool(runtime, "skill_search", { action: "search", tags: ["unclassified"] }) as { content: Array<{ text: string }> };
		assert.deepEqual(JSON.parse(unclassified.content[0].text).items.map((item: { name: string }) => item.name), [stale.name]);
		const loaded = await executeTool(runtime, "skill_search", { action: "load", name: skill.name }) as { content: Array<{ text: string }> };
		assert.equal(loaded.content[0].text, "# Exact instructions\r\nUse trustworthy assertions.\r\n");
		await assert.rejects(executeTool(runtime, "skill_search", { action: "search", tags: ["invented-tag"] }), /unknown.*tag/i);
	} finally { runtime.dispose(); }
});

test("catalog reuse never reuses prior file grants or stale descriptions", async () => {
	const skill = modelSkill("moving-guide");
	const runtime = createRuntime({ skills: [skill] });
	try {
		const sourceHash = hashSkill(skill.name, skill.description);
		writeFileSync(getProfilePaths(runtime.cwd).global, JSON.stringify({
			catalog: { version: 1, cards: { [skill.name]: { sourceHash, tags: ["testing"], summary: "Current guidance." } } },
		}));
		const begin = () => runtime.fire("before_agent_start", { prompt: "Check it", systemPromptOptions: { sections: {}, skills: [skill] } });
		for (const version of ["first", "second"]) {
			skill.baseDir = runtime.root;
			skill.filePath = join(runtime.root, version + ".md");
			writeFileSync(skill.filePath, version);
			await begin();
			const result = await executeTool(runtime, "skill_search", { action: "load", name: skill.name });
			assert.equal((result as { content: { text: string }[] }).content[0].text, version);
		}
		skill.description = "Check scope-specific state.";
		await begin();
		const result = await executeTool(runtime, "skill_search", { action: "search", tags: ["unclassified"] });
		assert.match((result as { content: { text: string }[] }).content[0].text, /scope-specific state/);
		runtime.writeConfig({ excludeSkills: [skill.name] });
		await begin();
		const excluded = await executeTool(runtime, "skill_search", { action: "search" });
		assert.equal(JSON.parse((excluded as { content: { text: string }[] }).content[0].text).total, 0);
	} finally { runtime.dispose(); }
});

test("a failed registry rebuild after session reset keeps native discovery instead of stale resolver metadata", async () => {
	const skill = { ...modelSkill(), description: "Review independently testable application boundaries. ".repeat(100) };
	const runtime = createRuntime({ skills: [skill] });
	try {
		writeFileSync(getProfilePaths(runtime.cwd).global, JSON.stringify({ catalog: { version: 1, cards: {
			[skill.name]: { summary: "Review independently testable application boundaries.", tags: ["architecture"], sourceHash: hashSkill(skill.name, skill.description) },
		} } }));
		await runtime.fire("before_agent_start", { prompt: "Review", systemPromptOptions: { sections: {}, skills: [skill] } });
		await runtime.fire("session_start", {});
		await runtime.fire("before_agent_start", { prompt: "Review", systemPromptOptions: { sections: {}, skills: [{ ...skill, name: " " }] } });
		const messages = [{ role: "system", sections: { skills: `<available_skills><skill><name>${skill.name}</name><description>${skill.description}</description><location>${skill.filePath}</location></skill></available_skills>` } }];
		assert.deepEqual(await runtime.fire("context_with_system", { messages }), [undefined]);
		assert.ok(runtime.notifications.some((message) => message.includes("failed open")));
	} finally { runtime.dispose(); }
});

function nativeCatalogBlock(skill: Skill): string {
	return nativeCatalogBlocks([skill]);
}

function writeTagCatalogProfile(runtime: ReturnType<typeof createRuntime>, skill: Skill): void {
	writeFileSync(getProfilePaths(runtime.cwd).global, JSON.stringify({ catalog: { version: 1, cards: {
		[skill.name]: { summary: "Review independently testable application boundaries.", tags: ["architecture"], sourceHash: hashSkill(skill.name, skill.description) },
	} } }));
}

function lastStatus(runtime: ReturnType<typeof createRuntime>): string {
	return runtime.notifications.at(-1) ?? "";
}

test("loading a skill cannot rewrite the same turn's prefetch but informs the next turn", async () => {
	const runtime = createRuntime({ config: { prefetchMin: 1, prefetchTarget: 1, prefetchMax: 1 } });
	try {
		const skills = Array.from({ length: 10 }, (_, index) => {
			const name = `assistant-${index}`;
			const baseDir = join(runtime.cwd, name);
			mkdirSync(baseDir);
			const filePath = join(baseDir, "SKILL.md");
			writeFileSync(filePath, "Instructions");
			return { ...modelSkill(name), description: "Review presentation changes. ".repeat(10), baseDir, filePath };
		});
		const block = nativeCatalogBlocks(skills);
		const turn = { prompt: "review presentation changes", systemPromptOptions: { sections: {}, skills } };
		const messages = [{ role: "system", sections: { skills: block } }, { role: "user", content: turn.prompt }];
		const project = async () => (await runtime.fire("context_with_system", { messages }))[0] as { messages: typeof messages };
		await runtime.fire("before_agent_start", turn);
		const first = await project();
		assert.ok(first.messages[1]!.content!.includes("assistant-0"));
		await executeTool(runtime, "skill_search", { action: "load", name: "assistant-1" });
		const next = await project();
		assert.deepEqual(next, first, "provider continuation keeps the original prefix");
		await runtime.fire("before_agent_start", turn);
		assert.ok((await project()).messages[1]!.content!.includes("assistant-1"));
	} finally { runtime.dispose(); }
});

test("a registry cannot serve project skill files after workspace trust is withdrawn", async () => {
	const runtime = createRuntime();
	try {
		const filePath = join(runtime.cwd, "SKILL.md");
		writeFileSync(filePath, "Project instructions");
		const skill = { ...modelSkill(), baseDir: runtime.cwd, filePath, sourceInfo: { scope: "project" } };
		const turn = { prompt: "test", systemPromptOptions: { sections: {}, skills: [skill] } };
		await runtime.fire("before_agent_start", turn);
		const load = () => executeTool(runtime, "skill_search", { action: "load", name: skill.name });
		await load();
		runtime.ctx.isProjectTrusted = () => false;
		await assert.rejects(load(), /workspace|registry|unknown skill/i);
		await runtime.fire("before_agent_start", turn);
		await assert.rejects(load(), /unknown skill/i);
	} finally { runtime.dispose(); }
});

test("status reports the catalog substitution that actually reached the latest request", async () => {
	const skill = { ...modelSkill(), description: "Review independently testable application boundaries. ".repeat(100) };
	const runtime = createRuntime({ skills: [skill] });
	try {
		writeTagCatalogProfile(runtime, skill);
		await runtime.fire("before_agent_start", { prompt: "Review", systemPromptOptions: { sections: {}, skills: [skill] } });
		const messages = [{ role: "system", sections: { skills: nativeCatalogBlock(skill) } }];
		const outcome = await runtime.fire("context_with_system", { messages });
		assert.notDeepEqual(outcome, [undefined], "the tag directory must actually replace the native block");
		await runtime.command();
		assert.ok(lastStatus(runtime).includes("last catalog:   replaced"), lastStatus(runtime));
		assert.ok(runtime.statuses.at(-1)?.includes("catalog replaced"), String(runtime.statuses.at(-1)));
	} finally { runtime.dispose(); }
});

test("a new session clears the previous request's catalog budget and savings diagnostics", async () => {
	const skill = { ...modelSkill(), description: "Review independently testable application boundaries. ".repeat(100) };
	const runtime = createRuntime({ skills: [skill] });
	try {
		writeTagCatalogProfile(runtime, skill);
		await runtime.fire("before_agent_start", { prompt: "Review", systemPromptOptions: { sections: {}, skills: [skill] } });
		await runtime.fire("context_with_system", { messages: [{ role: "system", sections: { skills: nativeCatalogBlock(skill) } }] });
		await runtime.command();
		assert.match(lastStatus(runtime), /last request:   [1-9]\d* chars/);
		assert.match(lastStatus(runtime), /catalog budget:[1-9]\d*\//);
		await runtime.fire("session_start", {});
		await runtime.command();
		assert.match(lastStatus(runtime), /last request:   0 chars; prefetch none/);
		assert.match(lastStatus(runtime), /catalog budget:0\/0 chars, 0 name-only/);
		assert.match(lastStatus(runtime), /last catalog:   none yet/);
	} finally { runtime.dispose(); }
});

test("status reports the guard reason when the native catalog is kept", async () => {
	const skill = { ...modelSkill(), description: "Review TypeScript." };
	const runtime = createRuntime({ skills: [skill] });
	try {
		writeTagCatalogProfile(runtime, skill);
		await runtime.fire("before_agent_start", { prompt: "Review TypeScript.", systemPromptOptions: { sections: {}, skills: [skill] } });
		const messages = [{ role: "system", sections: { skills: nativeCatalogBlock(skill) } }];
		assert.deepEqual(await runtime.fire("context_with_system", { messages }), [undefined], "a directory larger than the native block must not be used");
		await runtime.command();
		assert.ok(lastStatus(runtime).includes("last catalog:   native kept (not-smaller)"), lastStatus(runtime));
		assert.ok(runtime.statuses.at(-1)?.includes("catalog native (not-smaller)"), String(runtime.statuses.at(-1)));
	} finally { runtime.dispose(); }
});

test("a forced standalone catalog is reported as replaced only once its prepared bytes reach the provider", async () => {
	const skill = { ...modelSkill(), description: "Review independently testable application boundaries. ".repeat(100) };
	const runtime = createRuntime({ skills: [skill] });
	try {
		writeTagCatalogProfile(runtime, skill);
		await runtime.fire("before_agent_start", { prompt: "Review", systemPromptOptions: { sections: {}, skills: [skill], forceSystemPrompt: nativeCatalogBlock(skill) } });
		await runtime.fire("context_with_system", { messages: [{ role: "user", content: "Review the change." }] });
		await runtime.command();
		assert.ok(lastStatus(runtime).includes("last catalog:   native kept (forced-projection-unconfirmed)"), lastStatus(runtime));
		const payload = { system: nativeCatalogBlock(skill), messages: [{ role: "user", content: "Review the change." }] };
		const results = await runtime.fire("before_provider_request", { payload }) as Array<{ system?: string } | undefined>;
		// The substitution artifact depends on catalog size (one skill keeps the all-name index),
		// so the identity marker proves the rewrite; native XML entries never carry it.
		assert.ok(results[0]?.system?.includes("skill-optimizer:auto:v2"), "the payload pass must re-apply the substitution");
		assert.ok(runtime.statuses.at(-1)?.includes("catalog replaced"), String(runtime.statuses.at(-1)));
		await runtime.command();
		assert.ok(lastStatus(runtime).includes("last catalog:   replaced"), lastStatus(runtime));
	} finally { runtime.dispose(); }
});

test("a forced prompt cannot leave project prefetch in user text if the projection is discarded", async () => {
	const runtime = createRuntime();
	try {
		const skills = Array.from({ length: 10 }, (_, i) => ({
			...modelSkill(`project-${i}`), sourceInfo: { ...modelSkill().sourceInfo, scope: "project" as const },
			description: "Trace project diagnostics using regression tests. ".repeat(10),
		}));
		const native = nativeCatalogBlocks(skills);
		const prompt = "Trace project diagnostics";
		const messages = [{ role: "user", content: prompt }];
		await runtime.fire("before_agent_start", { prompt, systemPromptOptions: { sections: {}, skills, forceSystemPrompt: native } });
		const [patched] = await runtime.fire("context_with_system", { messages });
		assert.equal(patched, undefined);
		const project = async (system: string) => (await runtime.fire("before_provider_request", { payload: { system, messages } }))[0];
		assert.equal(await project("user-selected replacement"), undefined);
		assert.ok(await project(native), "a confirmed projection still compresses the forced system catalog");
		runtime.ctx.isProjectTrusted = () => false;
		assert.equal(await project(native), undefined);
	} finally { runtime.dispose(); }
});

test("forced projection rechecks workspace trust and resolver ownership immediately before delivery", async () => {
	const skill = { ...modelSkill(), description: "Review independently testable application boundaries. ".repeat(100) };
	const runtime = createRuntime({ skills: [skill] });
	try {
		const native = nativeCatalogBlock(skill);
		const path = getProfilePaths(runtime.cwd).project;
		mkdirSync(join(runtime.cwd, ".pi", "skill-optimizer"), { recursive: true });
		writeFileSync(path, JSON.stringify({ critical: [skill.name], catalog: { version: 1, cards: {
			[skill.name]: { summary: "Review interfaces.", tags: ["architecture"], sourceHash: hashSkill(skill.name, skill.description) },
		} } }));
		for (const change of ["trust", "resolver", "custom", "unchanged"]) {
			runtime.ctx.isProjectTrusted = () => true;
			runtime.activeTools.add("skill_search");
			const options = { sections: {} as Record<string, string>, skills: [skill], forceSystemPrompt: native };
			await runtime.fire("before_agent_start", { prompt: "Review", systemPromptOptions: options });
			await runtime.fire("context_with_system", { messages: [{ role: "user", content: "Review" }] });
			if (change === "trust") runtime.ctx.isProjectTrusted = () => false;
			if (change === "resolver") runtime.activeTools.delete("skill_search");
			if (change === "custom") options.sections.skills = "selected worker instructions";
			const [next] = await runtime.fire("before_provider_request", { payload: { system: native } }) as Array<{ system: string } | undefined>;
			if (change === "unchanged") assert.match(next?.system ?? "", /Configured\/universal skill names/);
			else assert.equal(next, undefined, change);
		}
	} finally { runtime.dispose(); }
});

function nativeCatalogBlocks(skills: readonly Skill[]): string {
	return `<available_skills>${skills.map((skill) =>
		`<skill><name>${skill.name}</name><description>${skill.description}</description><location>${(skill as { filePath?: string }).filePath ?? ""}</location></skill>`
	).join("")}</available_skills>`;
}

function skillSection(results: unknown[]): string {
	const first = results[0] as { messages?: Array<{ sections?: Record<string, string> }> } | undefined;
	return first?.messages?.[0]?.sections?.skills ?? "";
}

test("a partial existing card directory is not advertised as an all-name index", async () => {
	const skills = Array.from({ length: 100 }, (_, i) => modelSkill("long-name-for-partial-catalog-skill-" + i));
	const runtime = createRuntime({ skills });
	try {
		const first = skills[0];
		const sourceHash = hashSkill(first.name, first.description);
		writeFileSync(getProfilePaths(runtime.cwd).global, JSON.stringify({
			initVersion: INIT_PROFILE_VERSION, skillHashes: { [first.name]: sourceHash },
			catalog: { version: 1, cards: { [first.name]: { sourceHash, tags: ["review"], summary: "Review changes." } } },
		}));
		await runtime.fire("before_agent_start", { prompt: "Review the change.", systemPromptOptions: { sections: {}, skills } });
		assert.ok(runtime.notifications.some(m => m.includes("/skill-optimizer init")));
		assert.ok(!runtime.notifications.some(m => m.includes("in every request")));
	} finally { runtime.dispose(); }
});

test("init notice quantifies the index a large catalog would replace", async () => {
	const skills = Array.from({ length: 96 }, (_, index) =>
		modelSkill(`init-notice-large-catalog-skill-name-${String(index).padStart(2, "0")}`));
	const floorEstimate = 170 + skills.reduce((sum, skill) => sum + skill.name.length + 1, 0);
	assert.ok(floorEstimate > 3_500, "premise: this catalog's all-name floor exceeds the quantified threshold");
	const runtime = createRuntime({ skills });
	try {
		const event = { prompt: "Review TypeScript.", systemPromptOptions: { sections: {}, skills } };
		await runtime.fire("before_agent_start", event);
		await runtime.fire("before_agent_start", event);
		const notices = runtime.notifications.filter((message) => message.includes("/skill-optimizer init"));
		assert.equal(notices.length, 1, "the quantified nudge keeps one notice per readiness state");
		assert.match(notices[0] ?? "", /the 96-name skill index is at least ~\d+ chars in every request/);
		assert.match(notices[0] ?? "", /~3k-char tag directory/);
		assert.match(notices[0] ?? "", /one-time model cost/);
		assert.ok(!notices.includes(INIT_NOTICE), "a large catalog does not get the unquantified text");
		assert.equal(runtime.entries.length, 1, "notice key and session dedupe are unchanged");
	} finally { runtime.dispose(); }
});

test("recently loaded hints are session-frozen and never outrank the directory", async () => {
	const names = Array.from({ length: 12 }, (_, index) => `catalog-skill-with-a-descriptive-and-distinct-name-${index}`);
	const skills = names.map((name) => ({
		...modelSkill(name),
		description: "Review independently testable application boundaries and reliable regression tests.",
	})) as Skill[];
	const runtime = createRuntime({ skills });
	try {
		for (const skill of skills) {
			const baseDir = join(runtime.root, "skills", skill.name);
			mkdirSync(baseDir, { recursive: true });
			(skill as { filePath?: string }).filePath = join(baseDir, "SKILL.md");
			(skill as { baseDir?: string }).baseDir = baseDir;
			writeFileSync(join(baseDir, "SKILL.md"), `# ${skill.name}\n`, "utf8");
		}
		writeFileSync(getProfilePaths(runtime.cwd).global, JSON.stringify({ catalog: { version: 1, cards: Object.fromEntries(skills.map((skill) => [skill.name, {
			summary: skill.description,
			tags: ["architecture"],
			sourceHash: hashSkill(skill.name, skill.description),
		}])) } }));
		const usagePath = getGlobalUsagePath();
		const usage = { version: 1, updatedAt: new Date().toISOString(), skills: {
			[names[0]]: { count: 5, lastUsed: Date.now() },
			[names[1]]: { count: 3, lastUsed: Date.now() },
		} };
		writeFileSync(usagePath, JSON.stringify(usage));
		const block = nativeCatalogBlocks(skills);
		const messages = (): Array<{ role: string; sections: Record<string, string> }> => [{ role: "system", sections: { skills: block } }];

		await runtime.fire("before_agent_start", { prompt: "Review the change.", systemPromptOptions: { sections: {}, skills } });
		const first = skillSection(await runtime.fire("context_with_system", { messages: messages() }));
		assert.match(first, /skill_directory/, "the large-catalog directory must still be used");
		const hint = first.match(/\nRecently loaded here[^\n]*/)?.[0] ?? "";
		assert.ok(hint.includes("(usage metadata, not a recommendation)"), "catalog mode appends the frozen usage hint");
		assert.ok(hint.includes(`"${names[0]}"`) && hint.includes(`"${names[1]}"`), hint);
		assert.ok(!first.includes(names[4]), "an unloaded name is not a usage hint");

		await executeTool(runtime, "skill_search", { action: "load", name: names[4] });
		const second = skillSection(await runtime.fire("context_with_system", { messages: messages() }));
		assert.equal(second, first, "an in-session load cannot rewrite the stable base");

		const persisted = JSON.parse(readFileSync(usagePath, "utf8")) as typeof usage;
		persisted.skills[names[4]] = { count: 20, lastUsed: Date.now() };
		writeFileSync(usagePath, JSON.stringify(persisted));
		await runtime.fire("session_start", {});
		await runtime.fire("before_agent_start", { prompt: "Review the change.", systemPromptOptions: { sections: {}, skills } });
		const third = skillSection(await runtime.fire("context_with_system", { messages: messages() }));
		assert.notEqual(third, first, "a new session captures its own frozen hints");
		assert.ok(third.includes(`"${names[4]}"`), "the new session's capture follows current usage evidence");
		assert.equal(third.replace(/\nRecently loaded here[^\n]*/, ""), first.replace(/\nRecently loaded here[^\n]*/, ""),
			"only the hint line differs: the directory bytes are unchanged");
	} finally { runtime.dispose(); }
});

test("initialized discovery filters configured patterns before browsing and freezing usage hints", async () => {
	const hidden = Array.from({ length: 8 }, (_, index) => modelSkill(`internal-handbook-${index}`));
	const exact = { ...modelSkill("obsolete-handbook"), description: "Find the obsolete handbook." };
	const visible = Array.from({ length: 12 }, (_, index) => modelSkill(`public-engineering-handbook-with-distinct-name-${index}`));
	const visibleNames = new Set(visible.map(({ name }) => name));
	const skills = [...hidden, exact, ...visible];
	const runtime = createRuntime({ skills, config: { excludeSkills: [" INTERNAL-* ", " OBSOLETE-HANDBOOK "] } });
	try {
		const requested = hidden[0]!;
		requested.filePath = join(runtime.cwd, "SKILL.md");
		requested.baseDir = runtime.cwd;
		writeFileSync(requested.filePath, "Exact handbook instructions.");
		writeFileSync(getProfilePaths(runtime.cwd).global, JSON.stringify({ catalog: { version: 1, cards: Object.fromEntries(skills.map((skill) => [skill.name, {
			summary: skill.description, tags: ["architecture"], sourceHash: hashSkill(skill.name, skill.description),
		}])) } }));
		const now = Date.now();
		writeFileSync(getGlobalUsagePath(), JSON.stringify({ version: 1, updatedAt: new Date(now).toISOString(), skills: Object.fromEntries(
			[...hidden, exact, visible[0]!].map((skill, index) => [skill.name, { count: 100 - index * 10, lastUsed: now }]),
		) }));
		const start = { prompt: "Review TypeScript.", systemPromptOptions: { sections: {}, skills } };
		const messages = [{ role: "system", content: [], sections: { skills: nativeCatalogBlocks(skills) } }];
		await runtime.fire("before_agent_start", start);
		const section = skillSection(await runtime.fire("context_with_system", { messages }));
		const search = async (filters: Record<string, unknown>) => {
			const result = await executeTool(runtime, "skill_search", { action: "search", ...filters }) as { content: Array<{ text: string }> };
			return JSON.parse(result.content[0]!.text) as { total: number; items: Array<{ name: string }>; rest?: string[] };
		};
		for (const filters of [{}, { tags: ["architecture"] }, { tags: ["architecture"], query: requested.name }]) {
			const page = await search(filters);
			assert.equal(page.total, visible.length);
			assert.ok(page.items.length > 0);
			assert.ok([...page.items.map(({ name }) => name), ...(page.rest ?? [])].every((name) => visibleNames.has(name)));
		}
		assert.equal((await search({ query: "obsolete" })).total, 0);
		assert.match(section, /<skill_directory version="1" total="12"/);
		assert.ok(section.includes(`Recently loaded here (usage metadata, not a recommendation): ["${visible[0]!.name}"]`));
		assert.doesNotMatch(section, /internal-handbook|obsolete-handbook/);

		runtime.writeConfig({ excludeSkills: ["*"] });
		await runtime.fire("session_start", {});
		await runtime.fire("before_agent_start", start);
		assert.equal((await search({})).total, 0);
		assert.equal((await search({ tags: ["architecture"], query: "TypeScript" })).total, 0);
		const emptySection = skillSection(await runtime.fire("context_with_system", { messages }));
		assert.match(emptySection, /skill-optimizer:/);
		assert.doesNotMatch(emptySection, /internal-handbook|obsolete-handbook|public-engineering-handbook|Recently loaded here/);
		const forced = messages[0]!.sections.skills;
		await runtime.fire("before_agent_start", { ...start, systemPromptOptions: { ...start.systemPromptOptions, forceSystemPrompt: forced } });
		await runtime.fire("context_with_system", { messages });
		const [projected] = await runtime.fire("before_provider_request", { payload: { system: forced } }) as Array<{ system: string } | undefined>;
		assert.equal(projected?.system, emptySection);
		const loaded = await executeTool(runtime, "skill_search", { action: "load", name: requested.name }) as { content: Array<{ text: string }> };
		assert.equal(loaded.content[0]!.text, "Exact handbook instructions.");
		await assert.rejects(executeTool(runtime, "skill_search", { action: "load", name: requested.name.toUpperCase() }), /Unknown skill name/);
	} finally { runtime.dispose(); }
});
