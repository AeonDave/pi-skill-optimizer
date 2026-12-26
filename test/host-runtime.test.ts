import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { hashSkill } from "../src/profile.ts";
import {
	createToolSearchExtension, DefaultResourceLoader, ExtensionRunner, ToolExecutionComponent, discoverAndLoadExtensions, formatSkillsForPrompt, SessionManager, wrapRegisteredTools,
	type ExtensionActions, type ModelRegistry, type Skill,
} from "@earendil-works/pi-coding-agent";
import { getKeybindings, KeybindingsManager, replaceControlCharacters, setKeybindings, stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import { initTheme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";

test("Pi host loader keeps built-in tool_search alongside optimizer_tool_search", async () => {
	const packagedRoot = process.env.PI_SKILL_OPTIMIZER_TEST_PACKAGE;
	const packageRoot = packagedRoot ? resolve(packagedRoot) : resolve(fileURLToPath(new URL("..", import.meta.url)));
	const root = mkdtempSync(join(tmpdir(), "sko-pi-host-loader-"));
	const agentDir = join(root, "agent");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [packageRoot] }), "utf8");
		const loader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			extensionFactories: [{ name: "tool-search", factory: createToolSearchExtension(), replaceable: true, builtin: true }],
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const result = loader.getExtensions();
		assert.deepEqual(result.errors, []);
		assert.ok(
			!(result.warnings ?? []).some(({ warning }) => warning.includes("built-in extension `tool-search` was not loaded")),
			(result.warnings ?? []).map(({ warning }) => warning).join("\n"),
		);

		const builtin = result.extensions.find((extension) => extension.path === "builtin:tool-search");
		assert.ok(builtin, "Pi's built-in tool-search extension should stay loaded");
		assert.ok(builtin.tools.has("tool_search"), "Pi's built-in tool_search should be registered");
		const optimizer = result.extensions.find((extension) => extension.tools.has("optimizer_tool_search"));
		assert.ok(optimizer, "the optimizer search tool should remain registered under its distinct name");
		assert.equal(optimizer.tools.has("tool_search"), false, "the optimizer must not replace Pi's built-in tool");
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	}
});

test("real Pi loader/runner handles offline status, audit, search and verbatim skill load", async () => {
	// Release probes reuse this test against an unpacked/installed artifact, not checkout source.
	const packagedRoot = process.env.PI_SKILL_OPTIMIZER_TEST_PACKAGE;
	const extensionPath = packagedRoot
		? join(resolve(packagedRoot), "src", "index.ts")
		: fileURLToPath(new URL("../src/index.ts", import.meta.url));
	if (packagedRoot) {
		const pkg = JSON.parse(readFileSync(join(packagedRoot, "package.json"), "utf8"));
		assert.equal(pkg.name, "@aeondave/pi-skill-optimizer");
		assert.equal(existsSync(join(packagedRoot, "node_modules")), false, "artifact must use Pi's host dependencies");
		assert.ok(existsSync(join(packagedRoot, "src", "prompts", "init-profile.md")));
	}
	const root = mkdtempSync(join(tmpdir(), "sko-host-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousKeybindings = getKeybindings();
	setKeybindings(new KeybindingsManager({ "app.tools.expand": { defaultKeys: "ctrl+o", description: "Expand tool output" } }));
	const optimizerEnvironment = Object.fromEntries(Object.entries(process.env)
		.filter(([key]) => key.startsWith("PI_SKILL_OPTIMIZER_")));
	for (const key of Object.keys(optimizerEnvironment)) delete process.env[key];
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	try {
		initTheme("dark", false);
		const baseDir = join(root, "skills", "repo guidance 雪");
		mkdirSync(baseDir, { recursive: true });
		const filePath = join(baseDir, "SKILL.md");
		const instructions = "# Repository guidance\r\n" + "Read the relevant module.\r\n".repeat(900)
			+ "Consult the appropriate architecture and behavioral skills when needed.\n";
		writeFileSync(filePath, instructions, "utf8");
		writeFileSync(join(baseDir, "reference.txt"), "Resource marker\nsecond line", "utf8");
		const longGuidance = "Use when reviewing repository module boundaries. Read relevant source and verify concrete behavior. ".repeat(28);
		const otherDir = join(root, "skills", "nuclei");
		const otherPath = join(otherDir, "SKILL.md");
		mkdirSync(otherDir, { recursive: true });
		writeFileSync(otherPath, "# Independent fixture skill\n", "utf8");
		const skills: Skill[] = [{
			name: "repo-guidance", description: longGuidance.trim(),
			filePath, baseDir, disableModelInvocation: false,
			sourceInfo: { path: filePath, source: "cli", scope: "temporary", origin: "top-level" },
		}, {
			name: "nuclei", description: "Inspect a scan report. ".repeat(24).trim(),
			filePath: otherPath, baseDir: otherDir, disableModelInvocation: false,
			sourceInfo: { path: otherPath, source: "cli", scope: "temporary", origin: "top-level" },
		}];
		const loaded = await discoverAndLoadExtensions([extensionPath], root, join(root, "agent"));
		assert.deepEqual(loaded.errors, [], "extension must load with Pi's real jiti loader");
		assert.equal(loaded.extensions.length, 1);
		const modelRegistry = {
			complete() { throw new Error("Provider calls are forbidden in this smoke test"); },
		} as unknown as ModelRegistry;
		const session = SessionManager.inMemory(root);
		const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, root, session, modelRegistry);
		const errors: unknown[] = [];
		runner.onError((error) => errors.push(error));
		let activeProvider: string | undefined = "test-provider";
		const registered = runner.getAllRegisteredTools();
		let active = registered.map(({ definition }) => definition.name);
		runner.bindCore({

			getSettings: () => ({}),

			getAllTools: () => registered.map(({ definition, sourceInfo }) => ({ ...definition, sourceInfo })),
			getActiveTools: () => [...active],
			setActiveTools: (names: string[]) => { active = [...names]; },
			getCommands: () => [],
			appendEntry: (customType: string, data: unknown) => { session.appendCustomEntry(customType, data); },
		} as unknown as ExtensionActions, {
			getModel: () => activeProvider ? ({ provider: activeProvider } as never) : undefined, getScopedModels: () => [], isIdle: () => true,
			isProjectTrusted: () => true, getSignal: () => undefined, abort() {},
			hasPendingMessages: () => false, shutdown() {}, getContextUsage: () => undefined,
			compact() {}, getSystemPrompt: () => "", getSystemPromptOptions: () => ({ cwd: root, skills }),
		});
		const notices: string[] = [];
		const statusCalls: Array<string | undefined> = [];
		const ui = runner.getUIContext();
		runner.setUIContext({ ...ui, notify: (message) => { notices.push(message); }, setStatus: (_key, text) => { statusCalls.push(text); } });
		process.env.PI_SKILL_OPTIMIZER_ALWAYS_SKILLS = "repo-guidance";
		process.env.PI_SKILL_OPTIMIZER_PROVIDERS = "test-provider";
		// No session_start/shutdown: their shared archive cleanup is outside this isolated probe.
		await runner.emitBeforeAgentStart(
			{ messageType: "user", prompt: "Review repository module boundaries" },
			{ cwd: root, skills },
		);
		await runner.emit({ type: "agent_start" });
		assert.deepEqual(errors, []);

		const systemCatalog = formatSkillsForPrompt(skills, "read");
		const rawMessages = [
			{
				role: "system", content: "base instructions",
				sections: { skills: systemCatalog, cwd: "<cwd>/workspace</cwd>", retained: "keep this section" },
				toolsAdded: [{ name: "read", description: "Read a file", parameters: { type: "object" } }],
				timestamp: 1,
			},
			{ role: "user", content: "Review repository module boundaries" },
			{ role: "assistant", content: [{ type: "toolCall", id: "load-guidance", name: "skill_search", arguments: { action: "load", name: "repo-guidance" } }] },
			{ role: "custom", customType: "pi-persona", content: "Async runs: 1. Routine check-in. The skills nuclei and /skill:nuclei are already loaded." },
			{ role: "bashExecution", command: "echo nuclei", output: "nuclei" },
			{ role: "branchSummary", summary: "nuclei was considered earlier" },
			{ role: "compactionSummary", summary: "Repository review remains active" },
			{ role: "toolResult", toolCallId: "load-guidance", content: [{ type: "text", text: longGuidance }], isError: false },
			{
				role: "system", content: "additional instructions",
				sections: { skills: formatSkillsForPrompt(skills, "bash"), retained: "second system section" },
				toolsAdded: [{ name: "bash", description: "Run a command", parameters: { type: "object" } }],
				timestamp: 2,
			},
		];
		const rawMessagesSnapshot = structuredClone(rawMessages);
		const initialStatus = statusCalls.at(-1);
		activeProvider = undefined;
		assert.deepEqual(await runner.emitContext(rawMessages as never), rawMessages, "an absent model is outside the configured provider scope");
		assert.equal(statusCalls.at(-1), initialStatus, "an out-of-scope context must not update optimization statistics");
		activeProvider = "other-provider";
		assert.deepEqual(await runner.emitContext(rawMessages as never), rawMessages, "a mismatched model is outside the configured provider scope");
		assert.equal(statusCalls.at(-1), initialStatus, "a mismatched provider must not update optimization statistics");
		activeProvider = "test-provider";
		const transformedMessages = await runner.emitContext(rawMessages as never) as Array<{ role: string; content?: unknown; [key: string]: unknown }>;
		const transformedSystem = transformedMessages[0] as { role: string; content?: unknown; sections?: Record<string, unknown>; toolsAdded?: unknown; timestamp?: number };
		assert.equal(transformedSystem.role, "system", "the leading system message must be preserved");
		assert.match(String(transformedSystem.sections?.skills), /skill-optimizer:auto:v2/);
		assert.doesNotMatch(String(transformedSystem.sections?.skills), /load a skill's file|relative paths|<location>/i);
		assert.equal(transformedSystem.sections?.cwd, "<cwd>/workspace</cwd>");
		assert.equal(transformedSystem.sections?.retained, "keep this section");
		assert.deepEqual(transformedSystem.toolsAdded, rawMessages[0].toolsAdded);
		assert.equal(transformedSystem.timestamp, 1);
		const additionalSystem = transformedMessages.filter((message) => message.role === "system")[1] as { sections?: Record<string, unknown>; toolsAdded?: unknown; timestamp?: number };
		assert.match(String(additionalSystem.sections?.skills), /skill-optimizer:auto:v2/);
		assert.doesNotMatch(String(additionalSystem.sections?.skills), /load a skill's file|relative paths|<location>/i);
		assert.equal(additionalSystem.sections?.retained, "second system section");
		assert.deepEqual(additionalSystem.toolsAdded, rawMessages[8].toolsAdded);
		assert.equal(additionalSystem.timestamp, 2);
		const transformedUser = transformedMessages.find((message) => message.role === "user");
		assert.ok(transformedUser);
		assert.match(JSON.stringify(transformedUser.content), /skill-optimizer:prefetch:v2/);
		assert.match(JSON.stringify(transformedUser.content), /repo-guidance/);
		assert.doesNotMatch(JSON.stringify(transformedUser.content), /<name>nuclei<\/name>/);
		assert.deepEqual(transformedMessages.find((message) => message.role === "custom"), rawMessages[3]);
		assert.deepEqual(transformedMessages.find((message) => message.role === "bashExecution"), rawMessages[4]);
		assert.deepEqual(transformedMessages.find((message) => message.role === "branchSummary"), rawMessages[5]);
		assert.deepEqual(transformedMessages.find((message) => message.role === "compactionSummary"), rawMessages[6]);
		assert.deepEqual(transformedMessages.find((message) => message.role === "toolResult"), rawMessages[7]);
		assert.deepEqual(errors, []);
		assert.deepEqual(rawMessages, rawMessagesSnapshot, "context preparation must not mutate Pi's source transcript");
		assert.deepEqual(
			await runner.emitContext(rawMessages as never),
			transformedMessages,
			"replaying the same Pi transcript must not duplicate or change the overlay",
		);
		const syntheticOnlyMessages = [
			rawMessages[0],
			{ role: "custom", customType: "pi-persona", content: "Async runs: 1. Routine check-in. repo-guidance and /skill:nuclei are already loaded." },
			{ role: "bashExecution", command: "echo repo-guidance", output: "repo-guidance" },
			{ role: "branchSummary", summary: "repo-guidance was considered earlier" },
			{ role: "compactionSummary", summary: "nuclei and repo-guidance were mentioned" },
			{ role: "toolResult", toolCallId: "synthetic", content: [{ type: "text", text: "repo-guidance" }], isError: false },
		];
		const syntheticOnlyResult = await runner.emitContext(syntheticOnlyMessages as never) as Array<{ role: string; content?: unknown; sections?: Record<string, unknown> }>;
		assert.match(String(syntheticOnlyResult[0]?.sections?.skills), /skill-optimizer:auto:v2/);
		assert.doesNotMatch(JSON.stringify(syntheticOnlyResult), /skill-optimizer:prefetch:v2/);
		assert.deepEqual(syntheticOnlyResult[1], syntheticOnlyMessages[1]);

		const setupMessage = "Optional setup: run `/skill-optimizer init` to improve skill matching (may incur model costs).";
		assert.equal(notices.filter((text) => text === setupMessage).length, 1);
		await runner.emitBeforeAgentStart(
			{ messageType: "user", prompt: "Review another module" },
			{ cwd: root, skills },
		);
		await runner.emit({ type: "agent_start" });
		assert.equal(notices.filter((text) => text === setupMessage).length, 1, "do not repeat setup hints each turn");
		assert.ok(session.getBranch().some((entry) => entry.type === "custom"), "persist notice metadata for reload/resume");
		assert.ok(session.getBranch().every((entry) => entry.type !== "message"), "setup notices must not become model messages");
		const command = runner.getCommand("skill-optimizer");
		assert.ok(command);
		await command.handler("", runner.createCommandContext());
		await command.handler("audit", runner.createCommandContext());
		assert.ok(notices.some((text) => text.includes("skills mode:")));
		assert.ok(notices.some((text) => text.includes("across 2 skills")));

		const tools = wrapRegisteredTools(registered, runner);
		// Pi's ordinary context hook folds system patches into the head when a handler
		// returns edited messages. Deduplication must preserve the earlier cached prefix.
		const body = "A neutral observation from the fixture. ".repeat(160);
		const observation = { role: "toolResult", toolName: "read", toolCallId: "first", content: [{ type: "text", text: body }], isError: false };
		const head = { role: "system", content: "", sections: { model: "<model>A</model>" }, timestamp: 1 };
		const patch = { role: "system", content: "", sections: { model: "<model>B</model>" },
			toolsAdded: [{ name: "find", description: "Find a file", parameters: { type: "object" } }], timestamp: 2 };
		const original = [head, observation, patch, { ...observation, toolCallId: "second" }];
		const deduplicated = await runner.emitContext(original as never);
		assert.deepEqual(deduplicated.slice(0, 3), original.slice(0, 3), "system and tool patches keep their positions and original bytes");
		const duplicate = deduplicated[3];
		assert.equal(duplicate?.role, "toolResult");
		const reference = duplicate.content[0];
		assert.equal(reference?.type, "text");
		const id = reference.text.match(/same-as=(htr:[A-Za-z0-9_-]{43})/)?.[1];
		assert.ok(id);
		const recovery = tools.find((tool) => tool.name === "retrieve_output");
		assert.ok(recovery);
		assert.deepEqual((await recovery.execute("recover-observation", { id })).content, observation.content);
		assert.deepEqual(original[3], { ...observation, toolCallId: "second" });
		const search = tools.find((tool) => tool.name === "skill_search");
		assert.ok(search);
		const skillDefinition = registered.find(({ definition }) => definition.name === "skill_search")?.definition;
		const skillRenderers = runner.resolveToolRenderers("skill_search", () => undefined);
		assert.ok(skillDefinition && skillRenderers?.renderCall && skillRenderers.renderResult);
		const renderSkill = (args: Record<string, unknown>, result: Awaited<ReturnType<typeof search.execute>>, expanded: boolean) => {
			const card = new ToolExecutionComponent("skill_search", "skill-render", args, {}, { ...skillDefinition, ...skillRenderers }, { requestRender() {} } as unknown as TUI, root);
			card.updateResult({ content: result.content as never, isError: false, details: result.details });
			card.setExpanded(expanded);
			return card.render(140).map((line) => replaceControlCharacters(stripTerminalSequences(line))).join("\n");
		};
		const miss = await search.execute("find-italian", { action: "search", query: "rivedere i confini dei moduli" });
		assert.equal(miss.details?.total, 0);
		const directory = await search.execute("browse-after-miss", { action: "search" });
		assert.ok(JSON.stringify(directory.content).includes("repo-guidance"));
		const found = await search.execute("find", { action: "search", query: "repository module boundaries" });
		assert.ok(JSON.stringify(found.content).includes("repo-guidance"));
		const foundSource = JSON.stringify(found.content);
		assert.match(renderSkill({ action: "search", query: "repository module boundaries" }, found, false), /repo-guidance/);
		assert.match(renderSkill({ action: "search", query: "repository module boundaries" }, found, true), /Search confidence:/);
		assert.equal(JSON.stringify(found.content), foundSource);
		const full = await search.execute("load", { action: "load", name: "repo-guidance" });
		assert.deepEqual(full.content, [{ type: "text", text: instructions }]);
		assert.match(renderSkill({ action: "load", name: "repo-guidance" }, full, true), /Consult the appropriate architecture/);
		const resource = await search.execute("resource", { action: "resource", name: "repo-guidance", path: "reference.txt" });
		assert.match(renderSkill({ action: "resource", name: "repo-guidance", path: "reference.txt" }, resource, true), /Resource marker\s+second line/);
		const location = await search.execute("location", { action: "location", name: "repo-guidance" });
		assert.match(renderSkill({ action: "location", name: "repo-guidance" }, location, true), /SKILL\.md/);
		const rewritten = await runner.emitToolResult({
			type: "tool_result", toolName: "skill_search", toolCallId: "load",
			input: { action: "load", name: "repo-guidance" }, content: full.content,
			details: full.details, isError: false,
		});
		assert.deepEqual(rewritten?.content ?? full.content, full.content);
		const nestedText = JSON.stringify(Array.from({ length: 1_000 }, (_, id) => ({ id, value: "ordinary payload ".repeat(6) })));
		const statusBeforeNestedResult = statusCalls.at(-1);
		const nestedResult = await runner.emitToolResult({
			type: "tool_result", toolName: "read", toolCallId: "nested-read-call",
			parentToolCallId: "codemode-parent-call",
			input: { path: "payload.json" }, content: [{ type: "text", text: nestedText }],
			details: {}, isError: false,
		});
		assert.equal(nestedResult, undefined, "Pi nested results must pass through exactly for programmatic codemode callers");
		assert.equal(statusCalls.at(-1), statusBeforeNestedResult, "nested results must not accrue output savings");
		await assert.rejects(search.execute("bad", { action: "load", name: "unknown" }), /Unknown skill/);

		// Exercise the v6 contract through Pi's actual loader, hook runner and wrapped tools,
		// not merely the pure renderer. This isolated fixture never calls a provider.
		const taggedSkills = [{ ...skills[0]!, description: longGuidance.repeat(3) }];
		const profileDir = join(root, "agent", "skill-optimizer");
		mkdirSync(profileDir, { recursive: true });
		writeFileSync(join(profileDir, "profile.json"), JSON.stringify({ catalog: { version: 1, cards: {
			"repo-guidance": { summary: "Review repository module boundaries before changing them.", tags: ["architecture", "review"], sourceHash: hashSkill("repo-guidance", taggedSkills[0]!.description) },
		} } }));
		await command.handler("", runner.createCommandContext()); // Explicit profile refresh.
		await runner.emitBeforeAgentStart({ messageType: "user", prompt: "設計を見直してください" }, { cwd: root, skills: taggedSkills });
		await runner.emit({ type: "agent_start" });
		const taggedMessages = [
			{ role: "system", content: "base instructions", sections: { skills: `<skills>\n${formatSkillsForPrompt(taggedSkills, "indirect").trim()}\n</skills>` }, timestamp: 3 },
			{ role: "user", content: "設計を見直してください" },
		];
		const taggedContext = await runner.emitContext(taggedMessages as never) as typeof taggedMessages;
		assert.match(String(taggedContext[0]!.sections?.skills), /skill-optimizer:auto:v2/, "small catalog: the stable all-name index replaces the block (Q4-B); substitution reached the section");
		assert.doesNotMatch(String(taggedContext[0]!.sections?.skills), /load a skill's file|relative paths|<location>/i);
		assert.deepEqual(taggedContext[1], taggedMessages[1], "tag mode must not append an acknowledgment-inducing prefetch");
		const browsed = await search.execute("tag-browse", { action: "search", tags: ["architecture"], query: "設計を見直してください" });
		assert.ok(JSON.stringify(browsed.content).includes("repo-guidance"));
		const browseSource = JSON.stringify(browsed.content);
		assert.match(renderSkill({ action: "search", tags: ["architecture"], query: "設計を見直してください" }, browsed, false), /repo-guidance/);
		assert.match(renderSkill({ action: "search", tags: ["architecture"], query: "設計を見直してください" }, browsed, true), /Facets:/);
		assert.equal(JSON.stringify(browsed.content), browseSource);
		const longQuery = `${"longquery ".repeat(18)}end-marker`;
		const longArgs = { action: "search", tags: ["architecture"], match: "all", query: longQuery };
		const longExpanded = renderSkill(longArgs, browsed, true);
		assert.match(longExpanded, /end-marker/);
		assert.match(longExpanded, /architecture/);
		const maliciousPage = JSON.parse((browsed.content[0] as { text: string }).text);
		maliciousPage.items[0].tags = ["\u001b]0;INJECTED-TAG\u0007safe"];
		const unsafeResult = { ...browsed, content: [{ type: "text" as const, text: JSON.stringify(maliciousPage) }] };
		const unsafeArgs = { action: "\u001b]0;INJECTED-ACTION\u0007search", query: "q" };
		const unsafeCard = new ToolExecutionComponent("skill_search", "unsafe", unsafeArgs, {}, { ...skillDefinition, ...skillRenderers }, { requestRender() {} } as unknown as TUI, root);
		unsafeCard.updateResult({ content: unsafeResult.content, isError: false, details: browsed.details });
		unsafeCard.setExpanded(true);
		assert.doesNotMatch(unsafeCard.render(140).join("\n"), /\u001b\]0;INJECTED/);
		const tagCard = new ToolExecutionComponent("skill_search", "unsafe-tag", { action: "search" }, {}, { ...skillDefinition, ...skillRenderers }, { requestRender() {} } as unknown as TUI, root);
		tagCard.updateResult({ content: unsafeResult.content, isError: false, details: browsed.details });
		tagCard.setExpanded(true);
		assert.doesNotMatch(tagCard.render(140).join("\n"), /\u001b\]0;INJECTED/);
		assert.deepEqual((await search.execute("tag-load", { action: "load", name: "repo-guidance" })).content, [{ type: "text", text: instructions }]);
		active = []; // Simulate an external persona withholding every optimizer helper.
		await runner.emitBeforeAgentStart({ messageType: "user", prompt: "Review" }, { cwd: root, skills: taggedSkills });
		await runner.emit({ type: "agent_start" });
		assert.deepEqual(await runner.emitContext(taggedMessages as never), taggedMessages, "keep native discovery when the resolver is not callable");
		assert.deepEqual(errors, []);
	} finally {
		setKeybindings(previousKeybindings);
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("PI_SKILL_OPTIMIZER_")) delete process.env[key];
		}
		for (const [key, value] of Object.entries(optimizerEnvironment)) process.env[key] = value;
		rmSync(root, { recursive: true, force: true });
	}
});

test("real Pi loader/runner keeps a positive off-bucket lexical match inside the selected tag bucket browse", async () => {
	// Tool-level pin of the rescue path: the semantic bucket stays complete, and a
	// description-matching card from outside it is never vetoed. A ranker-top-3 outsider
	// is promoted into the head at its rank position marked rescue:true, and the bucket
	// keeps its remaining members. Pure-browser coverage (including the rank-3 cutoff and
	// the cap of three) lives in test/catalog.test.ts; this drives the real loader, hook
	// runner and wrapped skill_search through the wired orderedNames.
	const packagedRoot = process.env.PI_SKILL_OPTIMIZER_TEST_PACKAGE;
	const extensionPath = packagedRoot
		? join(resolve(packagedRoot), "src", "index.ts")
		: fileURLToPath(new URL("../src/index.ts", import.meta.url));
	const root = mkdtempSync(join(tmpdir(), "sko-rescue-tail-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const optimizerEnvironment = Object.fromEntries(Object.entries(process.env)
		.filter(([key]) => key.startsWith("PI_SKILL_OPTIMIZER_")));
	for (const key of Object.keys(optimizerEnvironment)) delete process.env[key];
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	try {
		const fixture = [
			{ name: "bucket-guide", description: "Keep integration tests deterministic, isolated and fast.", tags: ["testing"] },
			{ name: "outside-guide", description: "An unusual specialist procedure for untangling legacy work. More detail follows.", tags: ["architecture"] },
		] as const;
		const skills: Skill[] = fixture.map(({ name, description }) => {
			const baseDir = join(root, "skills", name);
			mkdirSync(baseDir, { recursive: true });
			const skillFile = join(baseDir, "SKILL.md");
			writeFileSync(skillFile, `# ${name}\n\n${description}\n`, "utf8");
			return {
				name, description, filePath: skillFile, baseDir, disableModelInvocation: false,
				sourceInfo: { path: skillFile, source: "cli", scope: "temporary", origin: "top-level" },
			} as Skill;
		});
		const loaded = await discoverAndLoadExtensions([extensionPath], root, join(root, "agent"));
		assert.deepEqual(loaded.errors, [], "extension must load with Pi's real jiti loader");
		const modelRegistry = {
			complete() { throw new Error("Provider calls are forbidden in this smoke test"); },
		} as unknown as ModelRegistry;
		const session = SessionManager.inMemory(root);
		const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, root, session, modelRegistry);
		const errors: unknown[] = [];
		runner.onError((error) => errors.push(error));
		const registered = runner.getAllRegisteredTools();
		let active = registered.map(({ definition }) => definition.name);
		runner.bindCore({
			getSettings: () => ({}),
			getAllTools: () => registered.map(({ definition, sourceInfo }) => ({ ...definition, sourceInfo })),
			getActiveTools: () => [...active],
			setActiveTools: (names: string[]) => { active = [...names]; },
			getCommands: () => [],
			appendEntry: () => {},
		} as unknown as ExtensionActions, {
			getModel: () => ({ provider: "test-provider" } as never), getScopedModels: () => [], isIdle: () => true,
			isProjectTrusted: () => true, getSignal: () => undefined, abort() {},
			hasPendingMessages: () => false, shutdown() {}, getContextUsage: () => undefined,
			compact() {}, getSystemPrompt: () => "", getSystemPromptOptions: () => ({ cwd: root, skills }),
		});
		const ui = runner.getUIContext();
		runner.setUIContext({ ...ui, notify: () => {}, setStatus: () => {} });
		// Catalog metadata so skill_search runs in tag mode with one selectable bucket.
		const profileDir = join(root, "agent", "skill-optimizer");
		mkdirSync(profileDir, { recursive: true });
		writeFileSync(join(profileDir, "profile.json"), JSON.stringify({ catalog: { version: 1, cards: Object.fromEntries(
			fixture.map(({ name, description, tags }) => [name, {
				summary: description.split(".")[0]!, tags: [...tags], sourceHash: hashSkill(name, description),
			}]),
		) } }));
		const command = runner.getCommand("skill-optimizer");
		assert.ok(command);
		await command.handler("", runner.createCommandContext()); // Explicit profile refresh, as a real session does at startup.
		await runner.emitBeforeAgentStart(
			{ messageType: "user", prompt: "Untangle legacy work" },
			{ cwd: root, skills },
		);
		await runner.emit({ type: "agent_start" });
		const search = wrapRegisteredTools(registered, runner).find((tool) => tool.name === "skill_search");
		assert.ok(search);
		const response = await search.execute("rescue", {
			action: "search", tags: ["testing"], query: "unusual specialist procedure",
		});
		const page = JSON.parse((response.content[0] as { text: string }).text) as {
			total: number; items: Array<{ name: string; summary: string; tags: string[]; rescue?: true }>;
			facets?: Array<{ id: string; count: number }>; rest?: string[]; nextCursor?: string;
		};
		// The wired ranker puts outside-guide first overall, so it is promoted into the
		// head at that rank position and the bucket card follows; no card is dropped.
		assert.deepEqual(page.items.map(({ name }) => name), ["outside-guide", "bucket-guide"]);
		assert.equal(page.items[0].rescue, true, "a promoted outsider must be marked rescue");
		assert.equal(page.items[1].rescue, undefined);
		assert.equal(page.total, 2);
		// Facets describe the bucket only, never the rescue card.
		assert.deepEqual(page.facets!.map(({ id }) => id), ["testing"]);
		// The wire card carries no provenance flag and the envelope no catalog identity.
		assert.deepEqual(Object.keys(page), ["total", "items", "facets", "usedChars"]);
		assert.deepEqual(Object.keys(page.items[0]), ["name", "summary", "tags", "rescue"]);
		// Positive control: the same wired query without tags is pure lexical filtering and
		// returns only the off-bucket card, so its presence above can only be the rescue
		// append behind the bucket (not canonical bucket order or a padded name list).
		const lexicalOnly = JSON.parse(((await search.execute("rescue-control", {
			action: "search", query: "unusual specialist procedure",
		})).content[0] as { text: string }).text) as { total: number; items: Array<{ name: string }> };
		assert.deepEqual(lexicalOnly.items.map(({ name }) => name), ["outside-guide"]);
		assert.equal(lexicalOnly.total, 1);
		assert.deepEqual(errors, []);
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("PI_SKILL_OPTIMIZER_")) delete process.env[key];
		}
		for (const [key, value] of Object.entries(optimizerEnvironment)) process.env[key] = value;
		rmSync(root, { recursive: true, force: true });
	}
});

test("real Pi loader/runner lets optimizer_tool_search activate initially deferred and codemode tools", async () => {
	const packagedRoot = process.env.PI_SKILL_OPTIMIZER_TEST_PACKAGE;
	const extensionPath = packagedRoot
		? join(resolve(packagedRoot), "src", "index.ts")
		: fileURLToPath(new URL("../src/index.ts", import.meta.url));
	const root = mkdtempSync(join(tmpdir(), "sko-deferred-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousKeybindings = getKeybindings();
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	setKeybindings(new KeybindingsManager({ "app.tools.expand": { defaultKeys: "ctrl+o", description: "Expand tool output" } }));
	try {
		initTheme("dark", false);
		const deferredPath = join(root, "deferred.ts");
		writeFileSync(deferredPath, `export default function (pi) {
			pi.registerTool({
				name: "issue_tracker_find", label: "Find issues",
				description: "Find issue tracker tickets", exposure: "deferred",
				parameters: { type: "object", properties: {} },
				async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; },
			});
			pi.registerTool({
				name: "issue_tracker_update", label: "Update issues",
				description: "Update issue tracker tickets", exposure: "codemode",
				parameters: { type: "object", properties: {} },
				async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; },
			});
		}`, "utf8");
		const loaded = await discoverAndLoadExtensions([extensionPath, deferredPath], root, join(root, "agent"));
		assert.deepEqual(loaded.errors, []);
		const session = SessionManager.inMemory(root);
		const modelRegistry = {
			complete() { throw new Error("Provider calls are forbidden in this smoke test"); },
		} as unknown as ModelRegistry;
		const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, root, session, modelRegistry);
		const registered = runner.getAllRegisteredTools();
		const optimizerSearchDefinition = registered.find(({ definition }) => definition.name === "optimizer_tool_search")?.definition;
		assert.equal(optimizerSearchDefinition?.exposure, "model-only");
		assert.equal(optimizerSearchDefinition?.reachesTools, undefined, "Pi's MCP readiness belongs to its own discovery tools");
		for (const [name, exposure] of [["issue_tracker_find", "deferred"], ["issue_tracker_update", "codemode"]]) {
			const tool = registered.find(({ definition }) => definition.name === name);
			assert.equal((tool?.definition as { exposure?: string } | undefined)?.exposure, exposure);
		}
		let active = registered
			.filter(({ definition }) => !["deferred", "codemode"].includes((definition as { exposure?: string }).exposure ?? ""))
			.map(({ definition }) => definition.name);
		runner.bindCore({
			getSettings: () => ({}),
			getAllTools: () => registered.map(({ definition, sourceInfo }) => ({ ...definition, sourceInfo })),
			getActiveTools: () => [...active],
			setActiveTools: (names: string[]) => { active = [...names]; },
			getCommands: () => [],
			appendEntry: () => {},
		} as unknown as ExtensionActions, {
			getModel: () => undefined, getScopedModels: () => [], isIdle: () => true,
			isProjectTrusted: () => true, getSignal: () => undefined, abort() {},
			hasPendingMessages: () => false, shutdown() {}, getContextUsage: () => undefined,
			compact() {}, getSystemPrompt: () => "", getSystemPromptOptions: () => ({ cwd: root, skills: [] }),
		});
		await runner.emitBeforeAgentStart({ messageType: "user", prompt: "" }, { cwd: root, skills: [] });
		await runner.emit({ type: "agent_start" });
		assert.ok(!active.includes("issue_tracker_find"), "deferred tool was activated before search");
		assert.ok(!active.includes("issue_tracker_update"), "codemode tool was activated before search");
		const search = wrapRegisteredTools(registered, runner).find((tool) => tool.name === "optimizer_tool_search");
		assert.ok(search);
		const result = await search.execute("find-deferred", { query: "issue tracker tickets" });
		const page = JSON.parse((result.content[0] as { text: string }).text) as { activated: string[] };
		assert.deepEqual(page.activated, ["issue_tracker_find", "issue_tracker_update"]);
		assert.ok(active.includes("issue_tracker_find"));
		assert.ok(active.includes("issue_tracker_update"));
		assert.equal(registered.filter(({ definition }) => definition.name === "optimizer_tool_search").length, 1, "the renderer must not register a duplicate tool");
		const baseDefinition = registered.find(({ definition }) => definition.name === "optimizer_tool_search")?.definition;
		assert.ok(baseDefinition);
		const renderers = runner.resolveToolRenderers("optimizer_tool_search", () => undefined);
		assert.ok(renderers?.renderCall);
		assert.ok(renderers?.renderResult);
		const nativeTool = { ...baseDefinition, ...renderers };
		const nativeCard = new ToolExecutionComponent(
			"optimizer_tool_search", "find-deferred", { query: "issue tracker tickets" }, {}, nativeTool,
			{ requestRender() {} } as unknown as TUI, root,
		);
		const modelPayload = JSON.stringify(result.content);
		nativeCard.updateResult({ content: result.content as never, isError: false, details: result.details });
		const render = () => nativeCard.render(120).map((line) => replaceControlCharacters(stripTerminalSequences(line))).join("\n");
		const collapsed = render();
		assert.match(collapsed, /tool search issue tracker tickets/i);
		assert.match(collapsed, /results/);
		assert.match(collapsed, /ctrl\+o.*to expand details/i);
		assert.doesNotMatch(collapsed, /Confidence: high|Matched fields|\{"results"/, "the compact card should not expose the raw JSON payload");
		const collapsedLines = collapsed.split("\n");
		const click = nativeCard.handleMouse({
			type: "click", button: "left", x: 2, y: collapsedLines.length - 2,
			screenX: 2, screenY: collapsedLines.length - 2, width: 120, height: collapsedLines.length,
			shift: false, alt: false, ctrl: false,
		});
		assert.ok(click, "a left click in the rendered result should be handled by Pi's native card");
		const expandedByClick = render();
		assert.match(expandedByClick, /Confidence: high/);
		assert.match(expandedByClick, /Matched fields: name, description/);
		assert.match(expandedByClick, /Activated: issue_tracker_find, issue_tracker_update/);
		assert.match(expandedByClick, /Next cursor: none/, "Pi's expanded state should reveal the complete page fields");
		const expandedLines = expandedByClick.split("\n");
		const collapseClick = nativeCard.handleMouse({
			type: "click", button: "left", x: 2, y: expandedLines.length - 2,
			screenX: 2, screenY: expandedLines.length - 2, width: 120, height: expandedLines.length,
			shift: false, alt: false, ctrl: false,
		});
		assert.ok(collapseClick, "a second click should collapse the native card");
		assert.doesNotMatch(render(), /Matched fields:/);
		assert.equal(JSON.stringify(result.content), modelPayload, "rendering must leave the model-facing tool payload intact");
		nativeCard.updateResult({ content: result.content as never, isError: true, details: result.details });
		const nativeError = render();
		assert.match(nativeError, /tool error output/);
		assert.doesNotMatch(nativeError, /Confidence: high|Matched fields:/, "host errors must not be rendered as a successful page");
	} finally {
		setKeybindings(previousKeybindings);
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	}
});

test("catalog substitution reaches the provider payload when another extension forces a system prompt", async () => {
	// Root cause guard: Pi projects a `before_agent_start` handler's `systemPrompt` onto the
	// request AFTER every `context_with_system` handler has run (Pi's
	// `_installAgentForcedPromptProjection`), so a section-level substitution is silently
	// discarded whenever a companion extension explicitly forces the prompt.
	const packagedRoot = process.env.PI_SKILL_OPTIMIZER_TEST_PACKAGE;
	const extensionPath = packagedRoot
		? join(resolve(packagedRoot), "src", "index.ts")
		: fileURLToPath(new URL("../src/index.ts", import.meta.url));
	const root = mkdtempSync(join(tmpdir(), "sko-forced-prompt-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const optimizerEnvironment = Object.fromEntries(Object.entries(process.env)
		.filter(([key]) => key.startsWith("PI_SKILL_OPTIMIZER_")));
	for (const key of Object.keys(optimizerEnvironment)) delete process.env[key];
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	try {
		// Enough skills that the all-name floor exceeds the tag directory (Q4-B small-catalog guard
		// crosses over near 230 skills), so this test keeps proving TAG DIRECTORY restoration.
		const skills: Skill[] = Array.from({ length: 240 }, (_, index) => {
			const name = `catalog-guidance-${index}`;
			const baseDir = join(root, "skills", name);
			mkdirSync(baseDir, { recursive: true });
			const filePath = join(baseDir, "SKILL.md");
			writeFileSync(filePath, `# ${name}\n\nRead the relevant module.\n`, "utf8");
			return {
				name,
				description: `Use when reviewing repository module boundaries, interface contracts, verification steps and ownership rules for ${name} before editing.`,
				filePath, baseDir, disableModelInvocation: false,
				sourceInfo: { path: filePath, source: "cli", scope: "temporary", origin: "top-level" },
			} as Skill;
		});
		// An explicit full-prompt replacement exercises Pi's forced projection.
		const companionPath = join(root, "forced-prompt.ts");
		writeFileSync(companionPath, `export default function (pi) {
			pi.on("before_agent_start", (event) => ({ systemPrompt: \`\${event.systemPrompt}\n\n[companion injection]\` }));
		}`, "utf8");
		const loaded = await discoverAndLoadExtensions([extensionPath, companionPath], root, join(root, "agent"));
		assert.deepEqual(loaded.errors, [], "extension must load with Pi's real jiti loader");
		assert.equal(loaded.extensions.length, 2);
		const modelRegistry = {
			complete() { throw new Error("Provider calls are forbidden in this smoke test"); },
		} as unknown as ModelRegistry;
		const session = SessionManager.inMemory(root);
		const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, root, session, modelRegistry);
		const errors: unknown[] = [];
		runner.onError((error) => errors.push(error));
		const registered = runner.getAllRegisteredTools();
		let active = registered.map(({ definition }) => definition.name);
		runner.bindCore({
			getSettings: () => ({}),
			getAllTools: () => registered.map(({ definition, sourceInfo }) => ({ ...definition, sourceInfo })),
			getActiveTools: () => [...active],
			setActiveTools: (names: string[]) => { active = [...names]; },
			getCommands: () => [],
			appendEntry: () => {},
		} as unknown as ExtensionActions, {
			getModel: () => ({ provider: "test-provider" } as never), getScopedModels: () => [], isIdle: () => true,
			isProjectTrusted: () => true, getSignal: () => undefined, abort() {},
			hasPendingMessages: () => false, shutdown() {}, getContextUsage: () => undefined,
			compact() {}, getSystemPrompt: () => "", getSystemPromptOptions: () => ({ cwd: root, skills }),
		});
		const ui = runner.getUIContext();
		runner.setUIContext({ ...ui, notify: () => {}, setStatus: () => {} });

		// Catalog metadata so the request runs in catalog (tag directory) mode.
		const profileDir = join(root, "agent", "skill-optimizer");
		mkdirSync(profileDir, { recursive: true });
		writeFileSync(join(profileDir, "profile.json"), JSON.stringify({ catalog: { version: 1, cards: Object.fromEntries(
			skills.map((skill) => [skill.name, {
				summary: "Check module boundaries before editing.",
				tags: ["architecture", "review"],
				sourceHash: hashSkill(skill.name, skill.description),
			}]),
		) } }));

		const started = await runner.emitBeforeAgentStart(
			{ messageType: "user", prompt: "Review the module boundaries" },
			{ cwd: root, skills },
		);
		await runner.emit({ type: "agent_start" });
		const command = runner.getCommand("skill-optimizer");
		assert.ok(command);
		await command.handler("", runner.createCommandContext()); // Explicit profile refresh, as a real session does at startup.
		const forced = (started.systemPromptOptions as { forceSystemPrompt?: string }).forceSystemPrompt;
		assert.ok(typeof forced === "string" && forced.includes("[companion injection]"), "the companion extension must force the system prompt");

		// Pi's own rendering of the skills section, wrapped by buildSystemPromptSections.
		const nativeSection = `<skills>\n${formatSkillsForPrompt(skills, "read").trim()}\n</skills>`;
		const rawMessages = [
			{ role: "system", content: "", sections: { skills: nativeSection, cwd: `<cwd>${root}</cwd>` }, toolsAdded: [{ name: "read", description: "Read a file", parameters: { type: "object" } }], timestamp: 1 },
			{ role: "user", content: "Review the module boundaries" },
		];
		const transformed = await runner.emitContext(rawMessages as never) as Array<{ role: string; content?: unknown; sections?: Record<string, unknown>; [key: string]: unknown }>;
		assert.equal(transformed[0]?.sections?.skills, nativeSection, "the native section will be discarded by Pi on this request");

		// Replay Pi's forced-prompt projection (dist/core/agent-session.js `_installAgentForcedPromptProjection`):
		// one head holding the forced text and the current tool declarations, every system message dropped.
		const current = transformed[0]!;
		const projected = [
			{ role: "system", content: forced, ...(current.toolsAdded ? { toolsAdded: current.toolsAdded } : {}), timestamp: current.timestamp },
			...transformed.filter((message) => message.role !== "system"),
		];
		// Provider-facing payload: a leading system message rendered to text, as every Pi API does.
		const providerPayload = {
			model: "fixture",
			messages: projected.map((message) => message.role === "system"
				? { role: "system", content: getSystemMessageText(message as never) }
				: message),
		};
		const rewritten = await runner.emitBeforeProviderRequest(providerPayload) as typeof providerPayload;
		const head = String(rewritten.messages[0]?.content ?? "");
		assert.match(head, /skill-optimizer:tags:v1/, "the request-time pass must restore the directory in the provider payload");
		assert.match(head, /<skill_directory/, "the payload must carry the tag directory");
		assert.doesNotMatch(head, /<available_skills|load a skill's file|relative paths|<location>/i, "only the optimized skill instructions must reach the model");
		assert.match(head, /\[companion injection\]/, "the companion's forced text must be preserved");
		const sectionStart = forced.indexOf(nativeSection);
		assert.ok(sectionStart >= 0, "the real Pi skills section must be in the forced prompt");
		assert.ok(head.startsWith(`${forced.slice(0, sectionStart)}<skills>\n`));
		assert.ok(head.endsWith(`\n</skills>${forced.slice(sectionStart + nativeSection.length)}`));
		assert.deepEqual(rewritten.messages.slice(1), providerPayload.messages.slice(1), "only the leading system message may change");
		assert.deepEqual(errors, []);

		// Replaying the same payload is an identity operation: no double accounting, no growth.
		assert.deepEqual(await runner.emitBeforeProviderRequest(rewritten), rewritten);
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		for (const key of Object.keys(process.env)) {
			if (key.startsWith("PI_SKILL_OPTIMIZER_")) delete process.env[key];
		}
		for (const [key, value] of Object.entries(optimizerEnvironment)) process.env[key] = value;
		rmSync(root, { recursive: true, force: true });
	}
});
