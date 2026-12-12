import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { contentText, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemMessage, getCurrentTools, getSystemMessageText } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension, DefaultResourceLoader, formatSkillsForPrompt, ModelRuntime, SessionManager, SettingsManager, type ExtensionFactory, type McpTransportFactory, type Skill } from "@earendil-works/pi-coding-agent";
import optimizer from "../src/index.ts";
import { hashSkill } from "../src/profile.ts";

test("native Pi grants can keep a deferred MCP tool callable without permitting its declaration", async () => {
	const root = await mkdtemp(join(tmpdir(), "sko-mcp-declaration-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	try {
		const name = "mcp__tickets__lookup";
		const fixture: ExtensionFactory = pi => {
			pi.registerTool({ name, label: "Ticket lookup", description: "Lookup tickets", parameters: Type.Object({}), exposure: "deferred",
				async execute() { return { content: [{ type: "text", text: "ticket" }], details: {} }; } });
		};
		const settings = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
		const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings,
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [optimizer, fixture] });
		await loader.reload();
		const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, modelsStorePath: join(root, "models.json"), refreshOnCreate: false, allowModelNetwork: false });
		const faux = fauxProvider({ provider: "tool-grant-offline", models: [{ id: "local" }] });
		modelRuntime.registerNativeProvider(faux.provider);
		await modelRuntime.setRuntimeApiKey("tool-grant-offline", "offline");
		let page = "";
		faux.setResponses([fauxAssistantMessage(fauxToolCall("optimizer_tool_search", { query: name }), { stopReason: "toolUse" }),
			context => { const result = context.messages.findLast(msg => msg.role === "toolResult"); if (result?.role === "toolResult") page = contentText(result.content); return fauxAssistantMessage("done"); }]);
		const { session } = await createAgentSession({ cwd: root, agentDir: root, model: faux.models[0], modelRuntime, settingsManager: settings,
			resourceLoader: loader, sessionManager: SessionManager.inMemory(root), tools: ["optimizer_tool_search"] });
		try {
			await session.prompt("Find the tickets tool");
			assert.ok(session.getCallableToolNames().includes(name));
			assert.ok(!session.getActiveToolNames().includes(name));
			const searched = JSON.parse(page);
			assert.ok(!searched.results.some((r: { name: string }) => r.name === name));
			assert.deepEqual(searched.activated, []);
		} finally { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); }
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(root, { recursive: true, force: true });
	}
});

test("Pi owns pending MCP namespaces, schema promotion, and codemode calls", { timeout: 20_000 }, async () => {
	const root = await mkdtemp(join(tmpdir(), "sko-native-mcp-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	try {
		const safeTool = "mcp__tickets__list";
		const scriptTool = "mcp__tickets__lookup";
		const excludedTool = "mcp__tickets__excluded";
		const inputSchema = { type: "object", properties: {} };
		const calls: Array<{ name: string; arguments: unknown }> = [];
		const connection = Promise.withResolvers<void>();
		const filePath = join(root, "SKILL.md");
		await writeFile(filePath, "Triage ticket severity and record the reason.\n");
		const skill: Skill = { name: "ticket-triage", description: "Triage tickets by severity, with a record of the reason. ".repeat(12).trim(),
			filePath, baseDir: root, disableModelInvocation: false,
			sourceInfo: { path: filePath, source: "cli", scope: "temporary", origin: "top-level" } };
		type Transport = ReturnType<McpTransportFactory>;
		const createTransport = (): Transport => {
			let receive: Parameters<Transport["onMessage"]>[0] = () => {};
			return {
				async start() {}, async close() {},
				onMessage(listener) { receive = listener; return () => {}; },
				onError() { return () => {}; }, onClose() { return () => {}; },
				async send(message) {
					if (!("id" in message) || !("method" in message)) return;
					let result: object;
					switch (message.method) {
						case "initialize":
							result = { protocolVersion: (message.params as { protocolVersion: string }).protocolVersion,
								serverInfo: { name: "tickets", version: "1" }, capabilities: { tools: {} } };
							break;
						case "tools/list":
							await connection.promise;
							result = { tools: [
								{ name: "list", description: "List tickets", inputSchema },
								{ name: "lookup", description: "Lookup tickets", inputSchema: { ...inputSchema, properties: { "$reference": { type: "string" } } } },
								{ name: "excluded", description: "Excluded tickets", inputSchema },
							] };
							break;
						case "tools/call": {
							const request = message.params as (typeof calls)[number];
							calls.push({ name: request.name, arguments: request.arguments });
							result = { content: [{ type: "text", text: "ticket ABC" }] };
							break;
						}
						default:
							assert.fail(`Unexpected MCP method ${message.method}`);
					}
					receive({ jsonrpc: "2.0", id: message.id, result });
				},
			};
		};
		const fixture: ExtensionFactory = (pi) => {
			pi.registerMcpServer("tickets", { command: "in-memory-fixture", exposure: "deferred" });
			pi.registerTool({ name: "catalog_report", label: "Catalog report", description: "List catalog report entries", parameters: Type.Object({}),
				async execute() {
					// The script must start and reach this unrelated tool before MCP finishes connecting.
					assert.ok(pi.getPendingNamespaces().some(({ namespace }) => namespace.name === "mcp__tickets"));
					connection.resolve();
					return { content: [{ type: "text", text: "active catalog report" }], details: {} };
				} });
		};
		const settings = SettingsManager.inMemory({ codemode: { mode: "only" }, retry: { enabled: false }, compaction: { enabled: false } });
		const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings,
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
			skillsOverride: () => ({ skills: [skill], diagnostics: [] }),
			extensionFactories: [optimizer, fixture, createCodemodeExtension(), createToolSearchExtension(), createMcpExtension({ createTransport })] });
		await loader.reload();
		const modelRuntime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, modelsStorePath: join(root, "models.json"), refreshOnCreate: false, allowModelNetwork: false });
		const faux = fauxProvider({ provider: "native-mcp-offline", models: [{ id: "local" }] });
		modelRuntime.registerNativeProvider(faux.provider);
		await modelRuntime.setRuntimeApiKey("native-mcp-offline", "offline");
		const results: string[] = [];
		faux.setResponses([
			(context) => {
				const sections = getCurrentSystemMessage(context.messages)?.sections;
				assert.match(sections?.skills ?? "", /skill-optimizer:auto:v2/);
				assert.match(sections?.codemode ?? "", /mcp__tickets.*connecting/);
				assert.doesNotMatch(sections?.mcp_servers ?? "", /tickets/);
				return fauxAssistantMessage(fauxToolCall("optimizer_tool_search", { query: "Lookup tickets" }), { stopReason: "toolUse" });
			},
			(context) => {
				const result = context.messages.findLast((message) => message.role === "toolResult");
				if (result?.role === "toolResult") results.push(contentText(result.content));
				return fauxAssistantMessage(fauxToolCall("codemode", { code: `
					const lookup = api("tickets");
					const catalog = await tools.catalog_report({});
					const apiInfo = await lookup;
					const ticket = await tools.mcp.tickets.lookup({ "$reference": "ABC" });
					return { apiInfo, ticket, catalog };
				`,
				}), { stopReason: "toolUse" });
			},
			(context) => {
				const result = context.messages.findLast((message) => message.role === "toolResult");
				if (result?.role === "toolResult") results.push(contentText(result.content));
				return fauxAssistantMessage(fauxToolCall("tool_search", { query: "tickets" }), { stopReason: "toolUse" });
			},
			(context) => {
				const result = context.messages.findLast((message) => message.role === "toolResult");
				if (result?.role === "toolResult") results.push(contentText(result.content));
				return fauxAssistantMessage("done");
			},
		]);
		const { session } = await createAgentSession({ cwd: root, agentDir: root, model: faux.models[0], modelRuntime,
			settingsManager: settings, resourceLoader: loader, sessionManager: SessionManager.inMemory(root),
			tools: ["read", "skill_search", "optimizer_tool_search", "codemode", "tool_search", "catalog_report"], excludeTools: [excludedTool],
		});
		try {
			await session.bindExtensions({});
			await session.prompt("Hello.");
			const lastReply = session.messages.findLast((message) => message.role === "assistant");
			assert.equal(faux.state.callCount, 4, lastReply?.role === "assistant" ? lastReply.errorMessage : undefined);
			assert.deepEqual(JSON.parse(results[0]!).activated, []);
			assert.ok(!results[0]!.includes(scriptTool));
			assert.match(results[1]!, /ticket ABC/);
			assert.match(results[1]!, /active catalog report/);
			assert.match(results[1]!, /\$reference/);
			assert.doesNotMatch(results[1]!, /excluded/);
			assert.ok(results[2]!.includes(safeTool), JSON.stringify({ results, tools: session.getAllTools().map(({ name }) => name), calls }));
			assert.ok(!results[2]!.includes(scriptTool));
			assert.deepEqual(calls, [{ name: "lookup", arguments: { "$reference": "ABC" } }]);
			assert.ok(session.getActiveToolNames().includes(safeTool));
			assert.ok(!session.getActiveToolNames().includes(scriptTool));
			assert.ok(session.getCallableToolNames().includes(scriptTool));
			assert.ok(!session.getAllTools().some(({ name }) => name === excludedTool));
		} finally {
			connection.resolve();
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(root, { recursive: true, force: true });
	}
});

test("Pi provider projection respects hidden resolvers and resumes optimization when they are visible", async () => {
	const root = await mkdtemp(join(tmpdir(), "sko-resolver-visibility-"));
	const previous = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
		key.startsWith("PI_SKILL_OPTIMIZER_") || ["PI_CODING_AGENT_DIR", "TMPDIR", "TMP", "TEMP"].includes(key)));
	for (const key of Object.keys(previous)) if (key.startsWith("PI_SKILL_OPTIMIZER_")) delete process.env[key];
	Object.assign(process.env, { PI_CODING_AGENT_DIR: root, TMPDIR: root, TMP: root, TEMP: root });
	try {
		const name = "review-fixture";
		const body = "Read the exact review fixture instructions.\n";
		const filePath = join(root, "SKILL.md");
		await writeFile(filePath, body);
		const skill: Skill = { name, description: "Review the repository interface contract. ".repeat(18).trim(),
			filePath, baseDir: root, disableModelInvocation: false,
			sourceInfo: { path: filePath, source: "cli", scope: "temporary", origin: "top-level" } };
		const report = Array.from({ length: 600 }, (_, index) => `Entry ${index} is ready for review.`).join("\n");
		let hideResolvers = true;
		const fixture: ExtensionFactory = (pi) => {
			pi.registerTool({ name: "fixture_report", label: "Fixture report", description: "Generate a fixture report",
				parameters: Type.Object({}), exposure: "model-only",
				prepareLoadout: () => hideResolvers ? { hiddenDeclarations: ["skill_search", "retrieve_output"] } : undefined,
				async execute() { return { content: [{ type: "text", text: report }], details: {} }; } });
		};
		const settings = SettingsManager.inMemory({ codemode: { mode: "only" }, retry: { enabled: false }, compaction: { enabled: false } });
		const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings,
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
			skillsOverride: () => ({ skills: [skill], diagnostics: [] }), extensionFactories: [optimizer, fixture, createCodemodeExtension()] });
		await loader.reload();
		const runtime = await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, modelsStorePath: join(root, "models.json"),
			refreshOnCreate: false, allowModelNetwork: false });
		const provider = "resolver-visibility-offline";
		const faux = fauxProvider({ provider, models: [{ id: "local" }] });
		runtime.registerNativeProvider(faux.provider);
		await runtime.setRuntimeApiKey(provider, "offline");
		const requests: Array<{ tools: string[]; prompt: string; results: Array<{ tool: string; text: string }> }> = [];
		const steps = [
			fauxToolCall("codemode", { code: `return await tools.skill_search({ action: "load", name: "${name}" });` }),
			fauxToolCall("fixture_report", {}),
			undefined,
			undefined,
			fauxToolCall("fixture_report", {}),
			undefined,
			undefined,
		];
		faux.setResponses(steps.map((step, index) => (context) => {
			const request = {
				tools: getCurrentTools(context.messages).map(({ name }) => name),
				prompt: getSystemMessageText(getCurrentSystemMessage(context.messages)!),
				results: context.messages.flatMap((message) => message.role === "toolResult"
					? [{ tool: message.toolName, text: contentText(message.content) }] : []),
			};
			requests.push(request);
			if (index === 5) {
				const id = request.results.at(-1)?.text.match(/full=(sko:[A-Za-z0-9_-]{43})/)?.[1];
				if (id) return fauxAssistantMessage(fauxToolCall("retrieve_output", { id, lineCount: 600 }), { stopReason: "toolUse" });
			}
			return step ? fauxAssistantMessage(step, { stopReason: "toolUse" }) : fauxAssistantMessage("done");
		}));
		const tools = ["read", "skill_search", "retrieve_output", "fixture_report"];
		const { session } = await createAgentSession({ cwd: root, agentDir: root, model: faux.models[0], modelRuntime: runtime,
			settingsManager: settings, resourceLoader: loader, sessionManager: SessionManager.inMemory(root),
			tools: [...tools, "codemode"] });
		try {
			await session.prompt("Hello.");
			assert.ok(session.getActiveToolNames().includes("retrieve_output"));
			assert.ok(session.getCallableToolNames().includes("skill_search"));
			assert.ok(!session.getCallableToolNames().includes("retrieve_output"));
			session.setActiveToolsByName(tools);
			await session.prompt("Hello again.");
			hideResolvers = false;
			await session.prompt("Hello once more.");

			assert.equal(requests.length, 7);
			assert.ok(requests[0]!.tools.includes("codemode"));
			assert.ok(!requests[0]!.tools.includes("skill_search"));
			assert.ok(!requests[0]!.tools.includes("retrieve_output"));
			assert.ok(requests[1]!.results.at(-1)?.text.includes(body.trim()));
			assert.ok(requests[2]!.results.at(-1)?.text === report, "hidden model-only recovery must leave the entire result visible");
			assert.match(requests[0]!.prompt, /skill-optimizer:auto:v2/);
			assert.ok(!requests[3]!.tools.includes("codemode"));
			assert.ok(!requests[3]!.tools.includes("skill_search"));
			assert.match(requests[3]!.prompt, /<name>review-fixture<\/name>/);
			assert.doesNotMatch(requests[3]!.prompt, /skill-optimizer:auto:v2/);
			assert.ok(requests[4]!.tools.includes("skill_search"));
			assert.ok(requests[4]!.tools.includes("retrieve_output"));
			assert.match(requests[4]!.prompt, /skill-optimizer:auto:v2/);
			assert.match(requests[5]!.results.at(-1)?.text ?? "", /full=sko:/);
			assert.equal(requests[6]!.results.at(-1)?.text, report);
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
	} finally {
		for (const key of ["PI_CODING_AGENT_DIR", "TMPDIR", "TMP", "TEMP"]) delete process.env[key];
		Object.assign(process.env, previous);
		await rm(root, { recursive: true, force: true });
	}
});

for (const installerFirst of [false, true]) for (const resolverAllowed of [false, true]) for (const replaceSections of [false, true]) {
	test(`custom worker skill instructions stay opaque; installer ${installerFirst ? "before" : "after"} optimizer, resolver ${resolverAllowed ? "allowed" : "denied"}, sections ${replaceSections ? "replaced" : "mutated"}`, async () => {
		const root = await mkdtemp(join(tmpdir(), "sko-preloaded-worker-"));
		const agentDir = join(root, "agent");
		const previous = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("PI_SKILL_OPTIMIZER_") || key === "PI_CODING_AGENT_DIR"));
		for (const key of Object.keys(process.env)) if (key.startsWith("PI_SKILL_OPTIMIZER_")) delete process.env[key];
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			await mkdir(agentDir);
			const skills: Skill[] = [];
			for (let index = 0; index < 240; index++) {
				const name = `worker-guidance-${index}`, baseDir = join(root, "skills", name), filePath = join(baseDir, "SKILL.md");
				await mkdir(baseDir, { recursive: true });
				await writeFile(filePath, `EXACT_BODY_${index}\n`);
				skills.push({ name, description: `Use ${name} for architecture verification. ${"Preserve source evidence and inspect relevant module boundaries. ".repeat(8)}`, filePath, baseDir, disableModelInvocation: false,
					sourceInfo: { path: filePath, source: "cli", scope: "temporary", origin: "top-level" } });
			}
			const selected = skills[0]!;
			const body = `BODY_PRELOAD_START\nThe following XML is an example and must remain verbatim:\n${formatSkillsForPrompt([selected], "read")}\nBODY_PRELOAD_END`;
			await writeFile(selected.filePath, body);
			const preloaded = await readFile(selected.filePath, "utf8");
			const profileDir = join(agentDir, "skill-optimizer");
			await mkdir(profileDir);
			await writeFile(join(profileDir, "profile.json"), JSON.stringify({ catalog: { version: 1, cards: Object.fromEntries(skills.map((skill) => [skill.name, {
				summary: "Check architecture boundaries before editing.", tags: ["architecture", "review"], sourceHash: hashSkill(skill.name, skill.description),
			}])) } }));
			const installer: ExtensionFactory = (pi) => {
				pi.on("before_agent_start", (event) => {
					if (replaceSections) event.systemPromptOptions.sections = { ...event.systemPromptOptions.sections, skills: preloaded };
					else event.systemPromptOptions.sections.skills = preloaded;
				});
			};
			const settings = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
			const loader = new DefaultResourceLoader({ cwd: root, agentDir, settingsManager: settings,
				noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
				skillsOverride: () => ({ skills, diagnostics: [] }), extensionFactories: installerFirst ? [installer, optimizer] : [optimizer, installer] });
			await loader.reload();
			const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, modelsStorePath: join(agentDir, "models.json"), refreshOnCreate: false, allowModelNetwork: false });
			const faux = fauxProvider({ provider: "preloaded-worker-offline", models: [{ id: "local" }] });
			runtime.registerNativeProvider(faux.provider);
			await runtime.setRuntimeApiKey("preloaded-worker-offline", "test-key-never-transmitted");
			let head = "";
			faux.setResponses([(context) => {
				head = context.messages.filter((message) => message.role === "system").map((message) => getSystemMessageText(message as never)).join("\n");
				return fauxAssistantMessage("complete");
			}]);
			const tools = resolverAllowed ? ["read", "skill_search"] : ["read"];
			const { session } = await createAgentSession({ cwd: root, agentDir, model: faux.models[0], modelRuntime: runtime,
				settingsManager: settings, resourceLoader: loader, sessionManager: SessionManager.inMemory(root), tools });
			try {
				await session.prompt("Use worker-guidance-0 to verify architecture boundaries.");
				assert.equal(faux.state.callCount, 1, "only the local faux provider is called");
				assert.ok(head.includes(preloaded), "preloaded instruction bodies, including catalog examples, must remain byte-for-byte intact");
				assert.equal(head.split("BODY_PRELOAD_START").length - 1, 1);
				assert.doesNotMatch(head, /skill-optimizer:tags:v1|<skill_directory|<skill_index|skill-optimizer:prefetch/);
				assert.doesNotMatch(head, /worker-guidance-239/, "the general skill catalog is omitted");
				assert.deepEqual(session.agent.state.tools.map((tool) => tool.name).sort(), tools.sort(), "the optimizer never widens the worker grant");
				assert.equal(loader.getSkills().skills.length, 240, "host metadata remains available outside the prompt");
				if (resolverAllowed) {
					const resolver = session.agent.state.tools.find((tool) => tool.name === "skill_search")!;
					const result = await resolver.execute("exact-load", { action: "load", name: "worker-guidance-1" } as never, new AbortController().signal);
					assert.equal(result.content[0]?.type === "text" ? result.content[0].text : "", "EXACT_BODY_1\n", "on-demand exact loading remains available");
				}
			} finally {
				await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
				session.dispose();
			}
		} finally {
			for (const key of Object.keys(process.env)) if (key.startsWith("PI_SKILL_OPTIMIZER_") || key === "PI_CODING_AGENT_DIR") delete process.env[key];
			for (const [key, value] of Object.entries(previous)) process.env[key] = value;
			await rm(root, { recursive: true, force: true });
		}
	});
}

for (const installerFirst of [false, true]) for (const replaceSkills of [false, true]) {
	test(`resolver follows final host skills; installer ${installerFirst ? "before" : "after"} optimizer, skills ${replaceSkills ? "replaced" : "mutated"}`, async () => {
		const root = await mkdtemp(join(tmpdir(), "sko-final-host-skills-"));
		const agentDir = join(root, "agent");
		const previous = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("PI_SKILL_OPTIMIZER_") || key === "PI_CODING_AGENT_DIR"));
		for (const key of Object.keys(process.env)) if (key.startsWith("PI_SKILL_OPTIMIZER_")) delete process.env[key];
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			const skills: Skill[] = [];
			for (const name of ["retained", "removed", "added"]) {
				const baseDir = join(root, "skills", name), filePath = join(baseDir, "SKILL.md");
				await mkdir(baseDir, { recursive: true });
				await writeFile(filePath, `BODY_${name}\n`);
				skills.push({ name, description: `Instructions for ${name}. ${"Assess application module ownership and interface contracts. ".repeat(20)}`.trim(), filePath, baseDir, disableModelInvocation: false,
					sourceInfo: { path: filePath, source: "cli", scope: "temporary", origin: "top-level" } });
			}
			const sectionExample = formatSkillsForPrompt([skills[0]!], "read").trim();
			const installer: ExtensionFactory = (pi) => {
				pi.on("before_agent_start", (event) => {
					event.systemPromptOptions.sections.codemode = sectionExample;
					event.systemPromptOptions.sections.mcp_servers = "Ticket search fixture";
					if (replaceSkills) event.systemPromptOptions.skills = [skills[0]!, skills[2]!];
					else event.systemPromptOptions.skills.splice(1, 1, skills[2]!);
				});
			};
			const settings = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
			const loader = new DefaultResourceLoader({ cwd: root, agentDir, settingsManager: settings,
				noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
				skillsOverride: () => ({ skills: skills.slice(0, 2), diagnostics: [] }), extensionFactories: installerFirst ? [installer, optimizer] : [optimizer, installer] });
			await loader.reload();
			const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, modelsStorePath: join(agentDir, "models.json"), refreshOnCreate: false, allowModelNetwork: false });
			const faux = fauxProvider({ provider: "final-host-skills-offline", models: [{ id: "local" }, { id: "second" }] });
			runtime.registerNativeProvider(faux.provider);
			await runtime.setRuntimeApiKey("final-host-skills-offline", "test-key-never-transmitted");
			const sections: Array<Record<string, string | null>> = [];
			const modelPatches: string[][] = [];
			faux.setResponses(Array.from({ length: 3 }, () => (context) => {
				sections.push(getCurrentSystemMessage(context.messages)?.sections ?? {});
				modelPatches.push(context.messages.filter((message) => message.role === "system").map((message) => Object.keys(message.sections ?? {})).flat());
				return fauxAssistantMessage("complete");
			}));
			const { session } = await createAgentSession({ cwd: root, agentDir, model: faux.models[0], modelRuntime: runtime,
				settingsManager: settings, resourceLoader: loader, sessionManager: SessionManager.inMemory(root), tools: ["read", "skill_search"] });
			try {
				await session.prompt("Hello.");
				const resolver = session.agent.state.tools.find((tool) => tool.name === "skill_search")!;
				const execute = (params: unknown) => resolver.execute("final-host-skills", params as never, new AbortController().signal);
				const result = await execute({ action: "search" });
				const page = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "null");
				assert.deepEqual(page.items.map((item: { name: string }) => item.name).sort(), ["added", "retained"]);
				await assert.rejects(() => execute({ action: "load", name: "removed" }), /Unknown skill/);
				const added = await execute({ action: "load", name: "added" });
				assert.equal(added.content[0]?.type === "text" ? added.content[0].text : "", "BODY_added\n");
				await session.prompt("Inspect the next change.");
				await session.setModel(faux.models[1]!);
				await session.prompt("Continue the review.");
				assert.equal(faux.state.callCount, 3);
				assert.match(sections[0]!.skills ?? "", /skill-optimizer:auto:v2/);
				assert.equal(sections[0]!.codemode, `<codemode>\n${sectionExample}\n</codemode>`);
				assert.equal(sections[0]!.mcp_servers, "<mcp_servers>\nTicket search fixture\n</mcp_servers>");
				assert.deepEqual(sections[1], sections[0], "the unchanged structured prompt must stay byte-stable");
				assert.equal(sections[2]!.skills, sections[0]!.skills);
				assert.match(sections[0]!.model ?? "", /local/);
				assert.match(sections[2]!.model ?? "", /second/);
				assert.deepEqual(modelPatches[1], modelPatches[0], "no duplicate section patch on a new human turn");
				assert.deepEqual(modelPatches[2], [...modelPatches[1]!, "model"], "Pi patches only its model section");
				assert.deepEqual(loader.getSkills().skills.map(({ name }) => name), ["retained", "removed"], "run-local edits preserve the resource loader's metadata");
			} finally {
				await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
				session.dispose();
			}
		} finally {
			for (const key of Object.keys(process.env)) if (key.startsWith("PI_SKILL_OPTIMIZER_") || key === "PI_CODING_AGENT_DIR") delete process.env[key];
			for (const [key, value] of Object.entries(previous)) process.env[key] = value;
			await rm(root, { recursive: true, force: true });
		}
	});
}
