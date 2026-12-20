import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, Skill } from "@earendil-works/pi-coding-agent";
import skillOptimizer from "../src/index.ts";
import { CATALOG_TAGS } from "../src/catalog.ts";
import { getGlobalUsagePath, getProfilePaths } from "../src/config.ts";
import { loadUsageFile, readStoredProfile, saveUsageDelta } from "../src/persistence.ts";

function liveRuntime(skillCount = 2, immediateCalls = 0, options: { mode?: "tui" | "rpc"; failAt?: number } = {}) {
	const root = mkdtempSync(join(tmpdir(), "sko-init-live-"));
	const env = { PI_CODING_AGENT_DIR: join(root, "agent"), TMPDIR: root, TMP: root, TEMP: root };
	const previousEnv = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
	// Session shutdown expires archived outputs. Keep that cleanup inside the fixture.
	Object.assign(process.env, env);
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	let command!: (args: string, ctx: ExtensionContext) => Promise<void>;
	const api = {
		registerToolRenderer() {},
		registerTool() {},
		registerCommand(_name: string, options: { handler: typeof command }) { command = options.handler; },
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) { handlers.set(event, handler); return () => {}; },
		getCommands() { return []; }, getActiveTools() { return []; }, getAllTools() { return []; }, setActiveTools() {},
	} as unknown as ExtensionAPI;
	skillOptimizer(api);
	const skills = Array.from({ length: skillCount }, (_, index) => ({
		name: `skill_${index}`, description: `Complete source ${index}`,
		filePath: join(root, `skill_${index}`, "SKILL.md"), baseDir: join(root, `skill_${index}`),
		disableModelInvocation: false, sourceInfo: { scope: "user" },
	})) as unknown as Skill[];
	for (const skill of skills) {
		mkdirSync(skill.baseDir, { recursive: true });
		writeFileSync(skill.filePath, "Fixture");
	}
	const widgets: Array<string[] | undefined> = [];
	const notices: string[] = [];
	const statuses: Array<string | undefined> = [];
	let calls = 0;
	let release!: () => void;
	const blocked = new Promise<void>((resolve) => { release = resolve; });
	const ctx = {
		isProjectTrusted: () => true,
		sessionManager: { getBranch: () => [] },
		cwd: root, mode: options.mode ?? "tui", hasUI: true, model: { provider: "test", id: "test-model" },
		modelRegistry: {
			complete(model: unknown, request: { messages: Array<{ content: Array<{ text: string }> }> }) {
				return this.stream(model, request, { signal: new AbortController().signal }).result();
			},
			stream(_model: unknown, request: { messages: Array<{ content: Array<{ text: string }> }> }, { signal }: { signal: AbortSignal }) {
				calls++;
				assert.ok(signal instanceof AbortSignal);
				const names = (JSON.parse(request.messages[0]!.content[0]!.text).skills as Array<{ name: string }>).map(({ name }) => name);
				const wait = calls <= immediateCalls ? Promise.resolve() : blocked;
				const fail = calls === options.failAt;
				const result = wait.then(() => fail ? { stopReason: "error", errorMessage: "429: Weekly/Monthly Limit Exhausted", content: [] } : ({ stopReason: "stop", content: [{ type: "text", text: JSON.stringify({
					processedSkills: names,
					catalogCards: Object.fromEntries(names.map((name) => [name, { summary: `Supports ${name}.`, tags: [CATALOG_TAGS[0]!.id] }])),
				}) }] }));
				return {
					async *[Symbol.asyncIterator]() {
						yield { type: "start" };
						yield { type: "thinking_delta", delta: "private thinking that must not be displayed" };
						await wait;
						yield { type: "text_delta", delta: "private JSON that must not be displayed" };
					},
					result: () => result,
				};
			},
		},
		getSystemPromptOptions: () => ({ skills }),
		ui: {
			notify(message: string) { notices.push(message); },
			setStatus(_key: string, value: string | undefined) { statuses.push(value); },
			setWidget(key: string, lines: string[] | undefined, options: { placement: string }) {
				assert.equal(key, "skill-optimizer-init");
				assert.equal(options.placement, "aboveEditor");
				widgets.push(lines && [...lines]);
			},
		},
	} as unknown as ExtensionContext;
	return {
		root, ctx, skills, command: (args: string) => command(args, ctx), handlers, widgets, notices, statuses,
		calls: () => calls, release,
		cleanup() {
			handlers.get("session_shutdown")?.({}, ctx);
			for (const [key, value] of previousEnv) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(root, { recursive: true, force: true });
		},
	};
}

test("init is visible above the editor before the first response and heartbeat never invents progress", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000 });
	const runtime = liveRuntime();
	try {
		const running = runtime.command("init");
		await nextTick();
		assert.equal(runtime.calls(), 1);
		assert.ok(runtime.widgets.length > 0, "a hidden footer cannot be the only progress surface");
		assert.match(runtime.widgets.at(-1)!.join("\n"), /0%/);
		assert.match(runtime.widgets.at(-1)!.join("\n"), /1\/1/);
		assert.match(runtime.widgets.at(-1)!.join("\n"), /test-model/);
		assert.equal(runtime.widgets.at(-1)!.length, 2);
		const before = runtime.widgets.at(-1)!.join("\n");
		t.mock.timers.tick(3_000);
		const after = runtime.widgets.at(-1)!.join("\n");
		assert.notEqual(after, before, "elapsed time must move while the provider has not completed");
		assert.match(after, /0%/);
		assert.doesNotMatch(after, /private thinking|private JSON/);
		runtime.release();
		await running;
		assert.deepEqual(runtime.widgets.at(-1), ["skill-optimizer · 2 skills ready · +2 ~0 -0 · 3s"]);
		assert.deepEqual(runtime.notices, [], "successful init must not leave duplicate messages in chat");
		assert.ok(runtime.statuses.every((value) => !value?.includes("init")), "no duplicate footer progress");
		assert.equal(Object.keys(readStoredProfile(getProfilePaths(runtime.root).global).hashes).length, 2);
		t.mock.timers.tick(3_000);
		assert.equal(runtime.widgets.at(-1), undefined);
		const count = runtime.widgets.length;
		t.mock.timers.tick(10_000);
		assert.equal(runtime.widgets.length, count, "completion must stop the heartbeat");
	} finally { runtime.cleanup(); }
});

test("failure and partial completion clear progress and leave one actionable warning", async () => {
	for (const failAt of [1, 2]) {
		const runtime = liveRuntime(21, 2, { failAt });
		try {
			await runtime.command("init");
			assert.equal(runtime.calls(), failAt);
			assert.equal(runtime.widgets.at(-1), undefined);
			assert.equal(runtime.notices.length, 1);
			assert.match(runtime.notices[0]!, failAt === 1 ? /init failed/ : /init incomplete · 1 pending/);
			assert.match(runtime.notices[0]!, /429.*Limit Exhausted/);
			assert.match(runtime.notices[0]!, /\/skill-optimizer init/);
			assert.equal(Object.keys(readStoredProfile(getProfilePaths(runtime.root).global).hashes).length, failAt === 1 ? 0 : 20);
		} finally { runtime.cleanup(); }
	}
});

test("RPC receives explicit start and completion messages and clears the widget immediately", async () => {
	const runtime = liveRuntime(1, 1, { mode: "rpc" });
	try {
		await runtime.command("init");
		assert.equal(runtime.widgets.at(-1), undefined);
		assert.equal(runtime.notices.length, 2);
		assert.match(runtime.notices[0]!, /init starting/);
		assert.match(runtime.notices[1]!, /init done/);
	} finally { runtime.cleanup(); }
});

test("a second init owns its own temporary result, including when the catalog is current", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000 });
	const runtime = liveRuntime(1, 1);
	try {
		await runtime.command("init");
		t.mock.timers.tick(2_000);
		await runtime.command("init");
		assert.equal(runtime.calls(), 1);
		t.mock.timers.tick(1_000);
		assert.deepEqual(runtime.widgets.at(-1), ["skill-optimizer · 1 skill ready · already current"]);
		assert.deepEqual(runtime.notices, []);
		await runtime.handlers.get("session_shutdown")?.({}, runtime.ctx);
		assert.equal(runtime.widgets.at(-1), undefined);
		const count = runtime.widgets.length;
		t.mock.timers.tick(10_000);
		assert.equal(runtime.widgets.length, count);
	} finally { runtime.cleanup(); }
});

test("status and init refuse a missing registered file until Pi reloads, then report confirmed removals", async () => {
	const runtime = liveRuntime(2, 1);
	try {
		await runtime.command("init");
		const path = getProfilePaths(runtime.root).global;
		const before = readStoredProfile(path);
		rmSync(runtime.skills[1]!.filePath);
		await runtime.command("");
		assert.match(runtime.notices.at(-1)!, /init readiness: .*\/reload/);
		await runtime.command("init");
		assert.match(runtime.notices.at(-1)!, /\/reload/);
		assert.equal(runtime.widgets.at(-1), undefined);
		assert.deepEqual(readStoredProfile(path), before);
		runtime.skills.pop(); // Pi's catalog after /reload
		await runtime.command("");
		assert.match(runtime.notices.at(-1)!, /init changes:\s+\+0 ~0 -1/);
		runtime.ctx.ui.confirm = async (_title, message) => {
			assert.match(message, /skill_1/);
			return true;
		};
		await runtime.command("init");
		assert.match(runtime.widgets.at(-1)![0]!, /^skill-optimizer · 1 skill ready · \+0 ~0 -1(?: · \d+s)?$/);
		assert.deepEqual(Object.keys(readStoredProfile(path).hashes), ["skill_0"]);
		assert.equal(runtime.calls(), 1);
	} finally { runtime.cleanup(); }
});

test("confirmed init forgets only matching global history and reports other historical names separately", async () => {
	const runtime = liveRuntime(3, 1);
	try {
		await runtime.command("init");
		const path = getGlobalUsagePath();
		const entry = { count: 5, lastUsed: Date.now() };
		const original = saveUsageDelta(path, { skill_0: entry, skill_1: entry, skill_2: entry, elsewhere: entry });
		runtime.skills.pop();
		runtime.skills[1]!.disableModelInvocation = true;
		await runtime.command("");
		assert.match(runtime.notices.at(-1)!, /usage history:.*2 outside.*catalog/);
		assert.deepEqual(loadUsageFile(path), original);
		runtime.ctx.ui.confirm = async () => false;
		await runtime.command("init");
		assert.deepEqual(loadUsageFile(path), original);
		runtime.ctx.ui.confirm = async (_title, message) => {
			assert.match(message, /usage history/);
			return true;
		};
		await runtime.command("init");
		assert.deepEqual(loadUsageFile(path), { skill_0: entry, skill_1: entry, elsewhere: entry });
		assert.match(runtime.widgets.at(-1)![0]!, /usage -1/);
		await runtime.command("init");
		assert.match(runtime.widgets.at(-1)![0]!, /already current/);
		assert.deepEqual(loadUsageFile(path), { skill_0: entry, skill_1: entry, elsewhere: entry });
	} finally { runtime.cleanup(); }
});

test("a profile conflict cannot erase history when the user confirms a removal", async () => {
	const runtime = liveRuntime(2, 1);
	try {
		await runtime.command("init");
		const path = getGlobalUsagePath();
		const original = saveUsageDelta(path, { skill_1: { count: 4, lastUsed: Date.now() } });
		runtime.skills.pop();
		runtime.ctx.ui.confirm = async () => {
			writeFileSync(getProfilePaths(runtime.root).global, "{}");
			return true;
		};
		await runtime.command("init");
		assert.match(runtime.notices.at(-1)!, /profile changed concurrently/);
		assert.deepEqual(loadUsageFile(path), original);
	} finally { runtime.cleanup(); }
});

test("usage activity concurrent with removal is retained and unrelated history survives", async () => {
	const runtime = liveRuntime(3, 1);
	try {
		await runtime.command("init");
		const path = getGlobalUsagePath();
		const entry = { count: 4, lastUsed: Date.now() };
		saveUsageDelta(path, { skill_1: entry, skill_2: entry });
		runtime.skills.splice(1);
		runtime.ctx.ui.confirm = async () => {
			saveUsageDelta(path, { skill_1: entry, another: entry });
			return true;
		};
		await runtime.command("init");
		assert.deepEqual(loadUsageFile(path), { skill_1: { ...entry, count: 8 }, another: entry });
		assert.match(runtime.widgets.at(-1)![0]!, /usage -1/);
	} finally { runtime.cleanup(); }
});

test("a partial catalog requires approval before any write or generation, even on mixed changes", async () => {
	const runtime = liveRuntime(2, 2);
	try {
		await runtime.command("init");
		const path = getProfilePaths(runtime.root).global;
		const before = readStoredProfile(path);
		const hidden = runtime.skills.pop()!;
		assert.ok(existsSync(hidden.filePath));
		runtime.skills[0]!.description = "Revised description";
		let prompts = 0;
		runtime.ctx.ui.confirm = async () => { prompts++; return false; };
		await runtime.command("init");
		assert.equal(prompts, 1);
		assert.equal(runtime.calls(), 1);
		assert.deepEqual(readStoredProfile(path), before);
		assert.equal(runtime.widgets.at(-1), undefined);
		await runtime.command("init --prune");
		assert.equal(runtime.calls(), 2);
		assert.match(runtime.widgets.at(-1)![0]!, /\+0 ~1 -1/);
	} finally { runtime.cleanup(); }
});

test("init --keep updates visible skills without pruning hidden cards, hashes, hints or usage", async () => {
	const runtime = liveRuntime(2, 2);
	try {
		await runtime.command("init");
		const path = getProfilePaths(runtime.root).global;
		const before = readStoredProfile(path);
		const usage = saveUsageDelta(getGlobalUsagePath(), { skill_1: { count: 7, lastUsed: Date.now() } });
		runtime.skills.pop();
		runtime.skills[0]!.description = "Revised description";
		runtime.ctx.ui.confirm = async () => assert.fail("keep must not request deletion");
		await runtime.command("init   --keep");
		const after = readStoredProfile(path);
		assert.equal(runtime.calls(), 2);
		assert.notEqual(after.hashes.skill_0, before.hashes.skill_0);
		assert.equal(after.hashes.skill_1, before.hashes.skill_1);
		assert.deepEqual(after.profile.catalog?.cards.skill_1, before.profile.catalog?.cards.skill_1);
		assert.deepEqual(loadUsageFile(getGlobalUsagePath()), usage);
		assert.match(runtime.widgets.at(-1)![0]!, /\+0 ~1 -0/);
		await runtime.command("init --keep");
		assert.equal(runtime.calls(), 2);
		assert.equal(readStoredProfile(path).revision, after.revision);
	} finally { runtime.cleanup(); }
});

test("a different project skill with the same name never consumes the global card", async () => {
	const runtime = liveRuntime(1, 2);
	try {
		await runtime.command("init");
		const paths = getProfilePaths(runtime.root);
		const original = readStoredProfile(paths.global);
		runtime.skills[0]!.sourceInfo.scope = "project";
		runtime.skills[0]!.description = "Distinct local guidance";
		await runtime.command("init --keep");
		const local = readStoredProfile(paths.project);
		assert.equal(runtime.calls(), 2);
		assert.ok(local.hashes.skill_0);
		assert.notEqual(local.hashes.skill_0, original.hashes.skill_0);
		assert.deepEqual(readStoredProfile(paths.global).profile, original.profile);
		assert.deepEqual(readStoredProfile(paths.global).hashes, original.hashes);
		await runtime.command("");
		assert.match(runtime.notices.at(-1)!, /init readiness: current/);
		assert.doesNotMatch(runtime.notices.at(-1)!, /scope repair/);
		await runtime.command("init");
		assert.equal(readStoredProfile(paths.project).revision, local.revision);
		assert.equal(runtime.calls(), 2);
	} finally { runtime.cleanup(); }
});

test("init rejects ambiguous options rather than falling through to status or pruning", async () => {
	const runtime = liveRuntime(2, 1, { mode: "rpc" });
	try {
		for (const command of ["init prune", "init -prune", "init --keep --prune"]) {
			await runtime.command(command);
			assert.match(runtime.notices.at(-1)!, /usage: .*init.*--keep.*--prune/i);
		}
		assert.equal(runtime.calls(), 0);
		assert.equal(existsSync(getProfilePaths(runtime.root).global), false);
		await runtime.command("init   --prune");
		assert.equal(runtime.calls(), 1);
	} finally { runtime.cleanup(); }
});

test("RPC must explicitly opt in to profile removals, never to an empty catalog", async () => {
	const rpc = liveRuntime(2, 1, { mode: "rpc" });
	try {
		await rpc.command("init");
		const rpcPath = getProfilePaths(rpc.root).global;
		const original = readStoredProfile(rpcPath);
		rpc.skills.pop();
		Object.defineProperty(rpc.ctx, "model", { value: undefined });
		await rpc.command("init");
		assert.match(rpc.notices.at(-1)!, /init --prune/);
		assert.deepEqual(readStoredProfile(rpcPath), original);
		await rpc.command("init --prune");
		assert.deepEqual(Object.keys(readStoredProfile(rpcPath).hashes), ["skill_0"]);
		const pruned = readStoredProfile(rpcPath);
		rpc.skills.pop();
		await rpc.command("init --prune");
		assert.match(rpc.notices.at(-1)!, /no model-invocable skills/);
		assert.deepEqual(readStoredProfile(rpcPath), pruned);
		assert.equal(rpc.calls(), 1);
	} finally { rpc.cleanup(); }
});

test("cancellation during the removal prompt cannot authorize a late write", async () => {
	const runtime = liveRuntime(2, 1);
	try {
		await runtime.command("init");
		const path = getProfilePaths(runtime.root).global;
		const before = readStoredProfile(path);
		runtime.skills.pop();
		runtime.ctx.ui.confirm = async (_title, _message, options) => {
			await runtime.command("cancel");
			assert.equal(options?.signal?.aborted, true);
			return true;
		};
		await runtime.command("init");
		assert.deepEqual(readStoredProfile(path), before);
		assert.equal(runtime.calls(), 1);
		assert.equal(runtime.widgets.at(-1), undefined);
		assert.match(runtime.notices.at(-1)!, /cancelled/);
	} finally { runtime.cleanup(); }
});

test("changes involving project removals show counts and never clear scope without approval", async () => {
	const runtime = liveRuntime(2, 1);
	try {
		runtime.skills[1]!.sourceInfo.scope = "project";
		await runtime.command("init");
		const paths = getProfilePaths(runtime.root);
		const project = readStoredProfile(paths.project);
		const global = readStoredProfile(paths.global);
		const usage = saveUsageDelta(getGlobalUsagePath(), { skill_1: { count: 4, lastUsed: Date.now() } });
		runtime.skills.pop();
		runtime.ctx.ui.confirm = async () => false;
		await runtime.command("init");
		assert.deepEqual(readStoredProfile(paths.project), project);
		assert.deepEqual(readStoredProfile(paths.global), global);
		runtime.ctx.ui.confirm = async () => true;
		await runtime.command("init");
		assert.match(runtime.widgets.at(-1)![0]!, /\+0 ~0 -1/);
		assert.deepEqual(readStoredProfile(paths.project).hashes, {});
		assert.deepEqual(readStoredProfile(paths.global).hashes, global.hashes);
		assert.deepEqual(loadUsageFile(getGlobalUsagePath()), usage);
		assert.equal(runtime.calls(), 1);
	} finally { runtime.cleanup(); }
});

test("files modified since session start require reload before generating metadata", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const runtime = liveRuntime(1, 1);
	try {
		await runtime.handlers.get("session_start")?.({}, runtime.ctx);
		const later = new Date(Date.now() + 10_000);
		utimesSync(runtime.skills[0]!.filePath, later, later);
		t.mock.timers.tick(12_000);
		await runtime.command("init --prune");
		assert.match(runtime.notices.at(-1)!, /\/reload/);
		assert.equal(runtime.calls(), 0);
		assert.equal(existsSync(getProfilePaths(runtime.root).global), false);
	} finally { runtime.cleanup(); }
});

test("cancel stops a stalled init, prevents late saves, and leaves no running timer", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000 });
	const runtime = liveRuntime();
	try {
		const running = runtime.command("init");
		await nextTick();
		await runtime.command("init");
		assert.equal(runtime.calls(), 1, "a second init must not start overlapping requests");
		assert.ok(runtime.notices.some((message) => /already running/i.test(message)));
		await runtime.command("cancel");
		await running;
		assert.ok(runtime.notices.some((message) => /init cancelled/i.test(message)));
		assert.equal(runtime.widgets.at(-1), undefined);
		assert.equal(runtime.notices.filter((message) => message.includes("cancel")).length, 2, "one overlap warning and one cancellation");
		assert.equal(existsSync(getProfilePaths(runtime.root).global), false);
		const count = runtime.widgets.length;
		runtime.release();
		await nextTick();
		t.mock.timers.tick(10_000);
		assert.equal(runtime.widgets.length, count);
		assert.equal(existsSync(getProfilePaths(runtime.root).global), false, "an aborted response cannot checkpoint later");
	} finally { runtime.cleanup(); }
});

test("revoking project trust before a batch completes prevents its checkpoint", async () => {
	const runtime = liveRuntime();
	try {
		const running = runtime.command("init");
		await nextTick();
		assert.equal(runtime.calls(), 1);
		runtime.ctx.isProjectTrusted = () => false;
		runtime.release();
		await running;
		const paths = getProfilePaths(runtime.root);
		assert.equal(existsSync(paths.global), false);
		assert.equal(existsSync(paths.project), false);
		assert.equal(runtime.calls(), 1);
	} finally { runtime.cleanup(); }
});

test("session shutdown aborts init and clears its widget without late notifications or writes", async () => {
	const runtime = liveRuntime();
	try {
		const running = runtime.command("init");
		await nextTick();
		await runtime.handlers.get("session_shutdown")?.({}, runtime.ctx);
		await running;
		assert.equal(runtime.widgets.at(-1), undefined);
		const noticeCount = runtime.notices.length;
		const widgetCount = runtime.widgets.length;
		runtime.release();
		await nextTick();
		assert.equal(runtime.notices.length, noticeCount);
		assert.equal(runtime.widgets.length, widgetCount);
		assert.equal(existsSync(getProfilePaths(runtime.root).global), false);
	} finally { runtime.cleanup(); }
});

test("cancel preserves the progress and checkpoint from completed batches", async () => {
	const runtime = liveRuntime(21, 1);
	try {
		const running = runtime.command("init");
		await nextTick();
		assert.equal(runtime.calls(), 2);
		assert.equal(Object.keys(readStoredProfile(getProfilePaths(runtime.root).global).hashes).length, 20);
		assert.match(runtime.widgets.at(-1)!.join("\n"), /95%/);
		await runtime.command("cancel");
		await running;
		assert.equal(Object.keys(readStoredProfile(getProfilePaths(runtime.root).global).hashes).length, 20);
		assert.equal(runtime.widgets.at(-1), undefined);
		assert.equal(runtime.notices.length, 1);
		assert.match(runtime.notices[0]!, /init cancelled.*20 skills saved.*resume/);
	} finally { runtime.cleanup(); }
});
