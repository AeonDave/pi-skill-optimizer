import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { contentText, fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import optimizer from "../src/index.ts";

const invoices = "Look up the customer invoices and billing totals.";
const weather = "Get the weather forecast for Rome.";
const tickets = "Search the support tickets by status.";

function tool(name: string, description: string, defaultActive = true): ExtensionFactory {
	return (pi) => {
		pi.registerTool({
			name, label: name, description, defaultActive, parameters: { type: "object", properties: {} },
			async execute() { return { content: [{ type: "text", text: `${name} ran` }], details: {} }; },
		});
	};
}

async function harness(run: (h: {

	manager: () => SessionManager;
	open: (manager: SessionManager, extra?: ExtensionFactory[], after?: ExtensionFactory[]) => Promise<Awaited<ReturnType<typeof createAgentSession>>["session"]>;
	say: (session: Awaited<ReturnType<typeof createAgentSession>>["session"], text: string, ...replies: ReturnType<typeof fauxAssistantMessage>[]) => Promise<TranscriptContext["messages"][]>;
	close: (session: Awaited<ReturnType<typeof createAgentSession>>["session"]) => Promise<void>;
}) => Promise<void>): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "sko-loadout-"));
	const agentDir = join(root, "agent"), cwd = join(root, "work");
	mkdirSync(agentDir);
	mkdirSync(cwd);
	const previous = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
		key.startsWith("PI_SKILL_OPTIMIZER_") || ["PI_CODING_AGENT_DIR", "PI_PERSONA_LEG"].includes(key)));
	for (const key of Object.keys(previous)) delete process.env[key];
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		const settings = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false }, defaultTools: ["+city_map", "+old_map", "-old_map", null as unknown as string] });
		const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null,
			modelsStorePath: join(agentDir, "models.json"), refreshOnCreate: false, allowModelNetwork: false });
		const faux = fauxProvider({ provider: "loadout-offline", models: [{ id: "local" }] });
		runtime.registerNativeProvider(faux.provider);
		await runtime.setRuntimeApiKey(faux.provider.name, "offline");
		await run({
			manager: () => SessionManager.create(cwd, join(root, "sessions")),
			async open(manager, extra = [], after = []) {
				const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: settings, noExtensions: true, noSkills: true,
					noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [
						tool("invoice_lookup", "Look up customer invoices and billing totals"),
						tool("weather_forecast", "Get the weather forecast for a city"),
						tool("ticket_search", "Search support tickets by status"), ...extra, optimizer, ...after] });
				await loader.reload();
				const { session } = await createAgentSession({ cwd, agentDir, model: faux.models[0]!, modelRuntime: runtime,
					settingsManager: settings, resourceLoader: loader, sessionManager: manager });
				await session.bindExtensions({ mode: "rpc" });
				return session;
			},
			async say(session, text, ...replies) {
				const requests: TranscriptContext["messages"][] = [];
				faux.setResponses([...replies, fauxAssistantMessage("done")].map((reply) => (context) => {
					requests.push(structuredClone(context.messages));
					return reply;
				}));
				await session.prompt(text);
				return requests;
			},
			async close(session) {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				session.dispose();
			},
		});
	} finally {
		for (const key of ["PI_CODING_AGENT_DIR", "PI_PERSONA_LEG"]) delete process.env[key];
		Object.assign(process.env, previous);
		rmSync(root, { recursive: true, force: true });
	}
}

test("a resumed session keeps every tool the model has already seen", async () => {
	await harness(async (h) => {
		const manager = h.manager();
		let session = await h.open(manager);
		await h.say(session, "Hello.");
		await h.say(session, invoices);
		assert.ok(session.getActiveToolNames().includes("weather_forecast"), "a declared tool is never withdrawn");
		await h.close(session);
		session = await h.open(SessionManager.open(manager.getSessionFile()!));
		await h.say(session, invoices);
		assert.ok(session.getActiveToolNames().includes("weather_forecast"));
		await h.close(session);
	});
});

test("a tool deferred before its first declaration names its resolver and survives a resume", async () => {
	await harness(async (h) => {
		const manager = h.manager();
		let session = await h.open(manager);
		const requests = await h.say(session, invoices, fauxAssistantMessage(fauxToolCall("weather_forecast", {}), { stopReason: "toolUse" }));
		assert.ok(!session.getActiveToolNames().includes("weather_forecast"));
		const failed = requests[1]!.findLast((message) => message.role === "toolResult");
		assert.ok(failed?.role === "toolResult" && failed.isError);
		assert.match(contentText(failed.content), /optimizer_tool_search.*weather_forecast/);
		await h.close(session);
		session = await h.open(SessionManager.open(manager.getSessionFile()!));
		await h.say(session, weather);
		assert.ok(session.getActiveToolNames().includes("weather_forecast"));
		await h.close(session);
	});
});

test("a persona restriction made before a resume is not undone", async () => {
	await harness(async (h) => {
		const manager = h.manager();
		let session = await h.open(manager);
		await h.say(session, "Hello.");
		session.setActiveToolsByName(session.getActiveToolNames().filter((name) => name !== "weather_forecast"));
		await h.say(session, "Hello again.");
		await h.close(session);
		session = await h.open(SessionManager.open(manager.getSessionFile()!));
		await h.say(session, weather);
		assert.ok(!session.getActiveToolNames().includes("weather_forecast"));
		await h.close(session);
	});
});

test("AUTO never defers the tools a Persona supervisor works through, nor anything in a delegated worker", async () => {
	await harness(async (h) => {
		const companions = ["delegate", "council", "flow", "intercom", "contact_supervisor", "contact_peer", "exocom_answer", "exocom_name", "agent_name", "memory", "backlog", "todo", "models", "script", "monitor", "timer"];
		let session = await h.open(h.manager(), companions.map((name) => tool(name, "Companion control")));
		await h.say(session, invoices);
		for (const name of companions) assert.ok(session.getActiveToolNames().includes(name), name);
		assert.ok(!session.getActiveToolNames().includes("weather_forecast"));
		await h.close(session);
		process.env.PI_PERSONA_LEG = "1";
		session = await h.open(h.manager());
		await h.say(session, invoices);
		assert.ok(session.getActiveToolNames().includes("weather_forecast"), "a worker's tools are part of its saved contract");
		await h.close(session);
	});
});

test("an opt-in tool enabled between session start and the first prompt survives resume", async () => {
	await harness(async (h) => {
		const extra = [tool("chart_export", "Export a rendered chart", false)];
		const manager = h.manager();
		let session = await h.open(manager, extra);
		session.setActiveToolsByName([...session.getActiveToolNames(), "chart_export"]);
		await h.say(session, invoices);
		const initiallyDeclared = session.getActiveToolNames().includes("chart_export");
		await h.close(session);
		session = await h.open(SessionManager.open(manager.getSessionFile()!), extra);
		await h.say(session, "Export a rendered chart.");
		assert.ok(session.getActiveToolNames().includes("chart_export"), "Pi must be able to restore the explicit activation");
		assert.ok(initiallyDeclared);
		await h.close(session);
	});
});

test("a tool the operator enabled in defaultTools is never deferred", async () => {
	await harness(async (h) => {
		const optIn = [tool("city_map", "Draw a map of a city", false), tool("city_map_export", "Export a rendered drawing"), tool("old_map", "Draw the previous chart style")];
		const manager = h.manager();
		let session = await h.open(manager, optIn);
		await h.say(session, invoices);
		assert.ok(session.getActiveToolNames().includes("city_map"));
		for (const name of ["weather_forecast", "city_map_export", "old_map"]) assert.ok(!session.getActiveToolNames().includes(name), name);
		await h.close(session);
		session = await h.open(SessionManager.open(manager.getSessionFile()!), optIn);
		await h.say(session, "Draw a map of the city.");
		assert.ok(session.getActiveToolNames().includes("city_map"));
		await h.close(session);
	});
});

test("moving to another branch follows that branch's tools, not the previous one's deferrals", async () => {
	await harness(async (h) => {
		const manager = h.manager();
		let session = await h.open(manager);
		await h.say(session, invoices);
		const fork = session.sessionManager.getLeafId()!;
		await h.say(session, weather);
		assert.ok(session.getActiveToolNames().includes("weather_forecast"));
		session.setActiveToolsByName(session.getActiveToolNames().filter((name) => name !== "weather_forecast"));
		await h.say(session, "Hello again.");
		const restricted = session.sessionManager.getLeafId()!;
		await h.close(session);

		const reopened = SessionManager.open(manager.getSessionFile()!);
		reopened.branch(fork);
		session = await h.open(reopened);
		await h.say(session, tickets);
		assert.ok(!session.getActiveToolNames().includes("weather_forecast"), "deferred here, never shown on this branch");
		await session.navigateTree(restricted);
		await h.say(session, weather);
		assert.ok(!session.getActiveToolNames().includes("weather_forecast"), "the host withdrew it on this branch");
		await h.close(session);
	});
});

test("moving before the first request brings back what was deferred since", async () => {
	await harness(async (h) => {
		const session = await h.open(h.manager());
		const start = session.sessionManager.getEntries()[0]!.id;
		await h.say(session, invoices);
		assert.ok(!session.getActiveToolNames().includes("weather_forecast"));
		await session.navigateTree(start);
		await h.say(session, weather);
		assert.ok(session.getActiveToolNames().includes("weather_forecast"));
		await h.close(session);
	});
});

test("tools restored when codemode starts late stay declared after it stops", async () => {
	await harness(async (h) => {
		const late: ExtensionFactory = (pi) => {
			let started = false;
			pi.on("before_agent_start", () => {
				if (!started) pi.setActiveTools([...pi.getActiveTools(), "codemode"]);
				started = true;
			});
		};
		const session = await h.open(h.manager(), [tool("codemode", "Run a script", false)], [late]);
		await h.say(session, invoices, fauxAssistantMessage(fauxToolCall("invoice_lookup", {}), { stopReason: "toolUse" }));
		assert.ok(session.getActiveToolNames().includes("weather_forecast"));
		session.setActiveToolsByName(session.getActiveToolNames().filter((name) => name !== "codemode"));
		await h.say(session, tickets);
		assert.ok(session.getActiveToolNames().includes("weather_forecast"), "the first run already declared it");
		await h.close(session);
	});
});
