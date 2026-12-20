import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, Skill } from "@earendil-works/pi-coding-agent";
import skillOptimizer from "../src/index.ts";
import { getProfilePaths } from "../src/config.ts";
import { readStoredProfile, writeProfileFiles } from "../src/persistence.ts";
import { computeFinalHashes, hashSkill, normalizeProfile, pruneProfileNames, type SkillOptimizerProfile } from "../src/profile.ts";
import { buildInitProfileWrites, planInitProfile } from "../src/init-profile.ts";
import { INIT_PROFILE_VERSION } from "../src/init-prompt.ts";
import { buildInitReadiness } from "../src/init-readiness.ts";
import { CATALOG_TAGS } from "../src/catalog.ts";
import { DEFAULT_INIT_BATCH_MAX_SKILLS } from "../src/generate.ts";

type CommandHandler = (args: string, ctx: ExtensionContext) => Promise<void> | void;

function registerExtension(): CommandHandler {
	let command: CommandHandler | undefined;
	const api = {
		registerToolRenderer() {},
		registerTool() {},
		registerCommand(name: string, options: { handler: CommandHandler }) {
			if (name === "skill-optimizer") command = options.handler;
		},
		on() { return () => {}; },
		getCommands() { return []; },
		getActiveTools() { return []; },
		getAllTools() { return []; },
		setActiveTools() {},
	} as unknown as ExtensionAPI;
	skillOptimizer(api);
	assert.ok(command);
	return (args, ctx) => {
		ctx.isProjectTrusted ??= () => true;
		for (const skill of (ctx as ExtensionCommandContext).getSystemPromptOptions().skills ?? []) {
			fs.mkdirSync(skill.baseDir, { recursive: true });
			if (!existsSync(skill.filePath)) fs.writeFileSync(skill.filePath, "Fixture");
		}
		// These fixtures define final provider responses; expose them through Pi's
		// streaming transport while live-stream behavior is covered in init-live.test.ts.
		ctx.modelRegistry.stream = ((_model: NonNullable<ExtensionContext["model"]>, request: Parameters<ExtensionContext["modelRegistry"]["complete"]>[1]) => {
			const result = ctx.modelRegistry.complete(_model, request);
			return {
				async *[Symbol.asyncIterator]() { await result; },
				result: () => result,
			};
		}) as unknown as typeof ctx.modelRegistry.stream;
		return command!(args, ctx);
	};
}

const planPaths = { global: "global.json", project: "project.json" };
const planSkill = (name: string, scope: "user" | "project", description = `Description for ${name}`): Skill =>
	({ name, description, sourceInfo: { scope } }) as Skill;
const skillHash = ({ name, description }: Skill): string => hashSkill(name, description);
const planCard = (skill: Skill) => ({ summary: skill.description, tags: [CATALOG_TAGS[0]!.id], sourceHash: skillHash(skill) });
const planStored = (profile: SkillOptimizerProfile, hashes: Record<string, string>, initVersion = INIT_PROFILE_VERSION) =>
	({ exists: true, profile, hashes, initVersion, revision: `revision-${initVersion}` });

function pendingInitWrites(plan: ReturnType<typeof planInitProfile>) {
	return buildInitProfileWrites({
		paths: planPaths,
		profile: pruneProfileNames(plan.baseProfile, [...plan.removed, ...plan.sourceChanges]),
		hashes: computeFinalHashes(plan.hashes, plan.changed, plan.storedHashes),
		skillCount: plan.summary.total,
		projectNames: plan.projectNames,
		retainedProject: plan.retainedProject,
		globalRevision: "global-revision",
		projectRevision: "project-revision",
		projectExists: true,
	});
}

test("manual and outdated project profiles do not regenerate current global owners or export local hints", () => {
	const globalSkill = planSkill("global-owner", "user");
	const global = planStored(normalizeProfile({
		queries: { [globalSkill.name]: ["global query"] },
		catalog: { version: 1, cards: { [globalSkill.name]: planCard(globalSkill) } },
	}), { [globalSkill.name]: skillHash(globalSkill) });
	const local = "local-manual";
	const projectProfile = normalizeProfile({
		critical: [globalSkill.name],
		queries: { [globalSkill.name]: ["private query"], [local]: ["local query"] },
		clusters: { mixed: [globalSkill.name, local] },
		negativeHints: { [local]: ["local negative"] },
		activation: { [local]: { kind: "behavioral", tasks: ["software-review"] } },
	});
	for (const version of [0, INIT_PROFILE_VERSION - 1]) {
		const project = planStored(projectProfile, {}, version);
		const unchanged = planInitProfile([globalSkill], planPaths, global, project, INIT_PROFILE_VERSION);
		assert.deepEqual(unchanged.changed, [], `project init version ${version} cannot force global generation`);
		assert.equal(unchanged.scopeRepair, false, "project-local hints are already in their intended scope");
		const newGlobal = planSkill("new-global", "user");
		const plan = planInitProfile([globalSkill, newGlobal], planPaths, global, project, INIT_PROFILE_VERSION);
		assert.deepEqual(plan.changed, [newGlobal.name]);
		assert.deepEqual(plan.removed, []);
		const [globalWrite, projectWrite] = pendingInitWrites(plan);
		assert.deepEqual(globalWrite, { path: planPaths.global, profile: global.profile, hashes: global.hashes,
			skillCount: 1, expectedRevision: "global-revision" });
		assert.deepEqual({ ...projectWrite, profile: { ...projectWrite.profile,
			clusters: { mixed: [...projectWrite.profile.clusters.mixed].sort() } },
		}, { path: planPaths.project, profile: projectProfile, hashes: {}, skillCount: 0, expectedRevision: "project-revision" });
	}
});

test("init targets outdated loaded project owners and preserves their unchanged data before replacement", () => {
	const globalSkill = planSkill("global-owner", "user");
	const projectSkill = planSkill("project-owner", "project");
	const global = planStored(normalizeProfile({ catalog: { version: 1, cards: { [globalSkill.name]: planCard(globalSkill) } } }),
		{ [globalSkill.name]: skillHash(globalSkill) });
	const project = planStored(normalizeProfile({
		queries: { [projectSkill.name]: ["legacy project query"] },
		catalog: { version: 1, cards: { [projectSkill.name]: planCard(projectSkill) } },
	}), { [projectSkill.name]: skillHash(projectSkill) }, INIT_PROFILE_VERSION - 1);
	const plan = planInitProfile([globalSkill, projectSkill], planPaths, global, project, INIT_PROFILE_VERSION, true);
	assert.deepEqual(plan.changed, [projectSkill.name]);
	assert.deepEqual(plan.sourceChanges, []);
	const [globalWrite, projectWrite] = pendingInitWrites(plan);
	assert.deepEqual(globalWrite.profile, global.profile);
	assert.deepEqual(projectWrite.profile, project.profile);
	assert.deepEqual(projectWrite.hashes, project.hashes);
});

test("a failed first generation retains a manually configured global owner too", () => {
	const skill = planSkill("local-guide", "user");
	const global = planStored(normalizeProfile({ queries: { [skill.name]: ["my routing phrase"] } }), {}, 0);
	const plan = planInitProfile([skill], planPaths, global, undefined, INIT_PROFILE_VERSION);
	assert.deepEqual(plan.changed, [skill.name]);
	assert.deepEqual(pendingInitWrites(plan)[0].profile, global.profile);
});

test("a failed first generation for a manually configured project owner keeps its local hints", () => {
	const projectSkill = planSkill("manual-project", "project");
	const global = planStored(normalizeProfile({}), {});
	const project = planStored(normalizeProfile({ queries: { [projectSkill.name]: ["manual project query"] } }), {}, 0);
	const plan = planInitProfile([projectSkill], planPaths, global, project, INIT_PROFILE_VERSION);
	assert.deepEqual(plan.changed, [projectSkill.name]);
	const [globalWrite, projectWrite] = pendingInitWrites(plan);
	assert.deepEqual(globalWrite.profile, global.profile);
	assert.deepEqual(projectWrite.profile, project.profile);
	assert.deepEqual(projectWrite.hashes, {});
});

test("keep preserves absent data in both scopes and still repairs loaded moves", () => {
	const moved = planSkill("moved", "user");
	const changed = planSkill("changed", "project");
	const absentGlobal = planSkill("absent-global", "user");
	const absentProject = planSkill("absent-project", "project");
	const cardOnly = planSkill("card-only", "project");
	const globalShared = planSkill("absent-shared", "user", "Global identity");
	const projectShared = planSkill("absent-shared", "project", "Project identity");
	const global = planStored(normalizeProfile({
		queries: { [absentGlobal.name]: ["global query"], [globalShared.name]: ["global shared query"] },
		catalog: { version: 1, cards: { [globalShared.name]: planCard(globalShared) } },
	}), { [absentGlobal.name]: skillHash(absentGlobal), [globalShared.name]: skillHash(globalShared) });
	const project = planStored(normalizeProfile({
		queries: { [moved.name]: ["moving query"], [absentProject.name]: ["project query"], [projectShared.name]: ["project shared query"] },
		catalog: { version: 1, cards: Object.fromEntries([moved, cardOnly, projectShared].map((skill) => [skill.name, planCard(skill)])) },
	}), {
		[moved.name]: skillHash(moved), [changed.name]: hashSkill(changed.name, "Stale description"),
		[absentProject.name]: skillHash(absentProject), [projectShared.name]: skillHash(projectShared),
	});
	const plan = planInitProfile([moved, changed], planPaths, global, project, INIT_PROFILE_VERSION, true);
	assert.deepEqual(plan.changed, [changed.name]);
	assert.deepEqual(plan.removed, []);
	assert.equal(plan.scopeRepair, true);
	assert.ok(plan.projectNames.has(absentProject.name));
	assert.equal(plan.hashes[absentProject.name], project.hashes[absentProject.name]);
	const [globalWrite, projectWrite] = pendingInitWrites(plan);
	assert.deepEqual(globalWrite.hashes, { ...global.hashes, [moved.name]: skillHash(moved) });
	assert.deepEqual(globalWrite.profile.queries, { ...global.profile.queries, [moved.name]: ["moving query"] });
	assert.deepEqual(globalWrite.profile.catalog?.cards, { [moved.name]: planCard(moved), [globalShared.name]: planCard(globalShared) });
	assert.deepEqual(projectWrite.hashes, { [absentProject.name]: skillHash(absentProject), [projectShared.name]: skillHash(projectShared) });
	assert.deepEqual(projectWrite.profile.queries, { [absentProject.name]: ["project query"], [projectShared.name]: ["project shared query"] });
	assert.deepEqual(projectWrite.profile.catalog?.cards, { [cardOnly.name]: planCard(cardOnly), [projectShared.name]: planCard(projectShared) });
	assert.deepEqual(new Set(planInitProfile([moved, changed], planPaths, global, project, INIT_PROFILE_VERSION).removed),
		new Set([absentGlobal.name, absentProject.name, cardOnly.name, projectShared.name]));
});

test("init --keep commits a loaded move without dropping either scope's missing data", async () => {
	const root = mkdtempSync(join(tmpdir(), "sko-init-keep-"));
	const cwd = join(root, "project");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	try {
		const paths = getProfilePaths(cwd);
		const missingGlobal = planSkill("shared-missing", "user", "Unloaded global description");
		const missingProject = planSkill("shared-missing", "project", "Unloaded project description");
		const moved = planSkill("moved", "user");
		const globalHashes = { [missingGlobal.name]: skillHash(missingGlobal) };
		const projectHashes = { [missingProject.name]: skillHash(missingProject) };
		writeProfileFiles([
			{ path: paths.global, expectedRevision: null, skillCount: 1, hashes: globalHashes,
				profile: normalizeProfile({ catalog: { version: 1, cards: { [missingGlobal.name]: planCard(missingGlobal) } } }) },
			{ path: paths.project, expectedRevision: null, skillCount: 2, hashes: { ...projectHashes, [moved.name]: skillHash(moved) },
				profile: normalizeProfile({ critical: [missingProject.name],
					catalog: { version: 1, cards: { [missingProject.name]: planCard(missingProject), [moved.name]: planCard(moved) } },
				}) },
		], INIT_PROFILE_VERSION);
		const notifications: string[] = [];
		const ctx = {
			cwd,
			modelRegistry: {},
			getSystemPromptOptions: () => ({ skills: [{
				...moved, filePath: join(root, "SKILL.md"), baseDir: root, disableModelInvocation: false,
			}] }),
			ui: { notify(message: string) { notifications.push(message); }, setStatus() {} },
		} as unknown as ExtensionContext;
		await registerExtension()("init --keep", ctx);
		const global = readStoredProfile(paths.global);
		const project = readStoredProfile(paths.project);
		assert.deepEqual(global.hashes, { ...globalHashes, [moved.name]: skillHash(moved) });
		assert.deepEqual(global.profile.catalog?.cards, { [missingGlobal.name]: planCard(missingGlobal), [moved.name]: planCard(moved) });
		assert.deepEqual(project.hashes, projectHashes);
		assert.deepEqual(project.profile.catalog?.cards, { [missingProject.name]: planCard(missingProject) });
		assert.deepEqual(project.profile.critical, [missingProject.name]);
		assert.ok(notifications.some((message) => message.includes("init done")));
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	}
});

test("init repairs a project skill stored in the global profile without calling the model", async () => {
	const root = mkdtempSync(join(tmpdir(), "sko-init-"));
	const cwd = join(root, "project");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	try {
		const paths = getProfilePaths(cwd);
		const description = "Project-only routing skill";
		writeProfileFiles([{
			path: paths.global,
			profile: {
				critical: [],
				queries: { project_skill: ["project routing"] },
				clusters: {},
				negativeHints: {},
				catalog: { version: 1, cards: {
					project_skill: {
						summary: "Routes project-specific tasks.",
						tags: [CATALOG_TAGS[0]!.id],
						sourceHash: hashSkill("project_skill", description),
					},
				} },
			},
			skillCount: 1,
			hashes: { project_skill: hashSkill("project_skill", description) },
			expectedRevision: null,
		}], INIT_PROFILE_VERSION);

		let modelCalls = 0;
		const skill = {
			name: "project_skill",
			description,
			filePath: join(cwd, ".agents", "skills", "project_skill", "SKILL.md"),
			baseDir: join(cwd, ".agents", "skills", "project_skill"),
			disableModelInvocation: false,
			sourceInfo: { scope: "project" },
		} as unknown as Skill;
		const notifications: string[] = [];
		const ctx = {
			cwd,
			model: { provider: "test", id: "test" },
			modelRegistry: {
				async complete() {
					modelCalls += 1;
					throw new Error("model must not be called for a scope-only repair");
				},
			},
			getSystemPromptOptions: () => ({ skills: [skill] }),
			ui: {
				notify(message: string) { notifications.push(message); },
				setStatus() {},
			},
		} as unknown as ExtensionContext;

		await registerExtension()("init", ctx);

		assert.equal(modelCalls, 0);
		assert.equal(existsSync(paths.project), true);
		assert.deepEqual(readStoredProfile(paths.global).hashes, {});
		assert.deepEqual(readStoredProfile(paths.project).hashes, {
			project_skill: hashSkill("project_skill", description),
		});
		assert.deepEqual(readStoredProfile(paths.project).profile.queries, {
			project_skill: ["project routing"],
		});
		assert.ok(notifications.some((message) => message.includes("init done")));
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	}
});

test("init checkpoints a successful batch, avoids a stale final rewrite, and keeps progress transient", async () => {
	const root = mkdtempSync(join(tmpdir(), "sko-init-checkpoint-"));
	const cwd = join(root, "project");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	try {
		const paths = getProfilePaths(cwd);
		const skills = Array.from({ length: DEFAULT_INIT_BATCH_MAX_SKILLS + 1 }, (_, index) => ({
			name: `skill_${String(index).padStart(3, "0")}`,
			description: `Routing description ${index}`,
			filePath: join(root, "skills", `skill_${index}`, "SKILL.md"),
			baseDir: join(root, "skills", `skill_${index}`),
			disableModelInvocation: false,
			sourceInfo: { scope: "user" },
		})) as unknown as Skill[];
		const notifications: string[] = [];
		const statuses: Array<string | undefined> = [];
		let modelCalls = 0;
		const ctx = {
			cwd,
			model: { provider: "test", id: "test" },
			modelRegistry: {
				async complete(_model: unknown, request: { systemPrompt: string; messages: Array<{ content: Array<{ text: string }> }> }) {
					modelCalls += 1;
					const body = JSON.parse(request.messages[0].content[0].text) as {
						skills: Array<{ name: string }>;
					};
					assert.match(request.systemPrompt, /substitutes/);
					assert.doesNotMatch(request.systemPrompt, /confusable or complementary/);
					assert.match(request.systemPrompt, /behavioral kind does not imply universal/);
					assert.match(request.systemPrompt, /software-change/);
					assert.doesNotMatch(request.systemPrompt, /\{\{ACTIVATION_TASKS\}\}/);
					assert.match(request.systemPrompt, /catalogCards/);
					assert.doesNotMatch(request.systemPrompt, /\{\{CATALOG_TAGS\}\}/);
					if (modelCalls === 2) {
						const current = readStoredProfile(paths.global);
						writeProfileFiles([{
							path: paths.global,
							profile: { ...current.profile, critical: [...current.profile.critical, "external-writer"] },
							skillCount: Object.keys(current.hashes).length,
							hashes: current.hashes,
							expectedRevision: current.revision,
						}], INIT_PROFILE_VERSION);
						return { stopReason: "aborted", content: [] };
					}
					const names = body.skills.map((skill) => skill.name);
					return {
						stopReason: "stop",
						content: [{
							type: "text",
							text: JSON.stringify({
								processedSkills: names,
								catalogCards: Object.fromEntries(names.map((name) => [name, {
									summary: `Provides ${name} capabilities.`,
									tags: [CATALOG_TAGS[0]!.id],
								}])),
								critical: names,
								activation: {
									skill_000: { kind: "specialist", tasks: ["software-change"] },
									"foreign-owner": { kind: "behavioral", tasks: ["software-change"] },
								},
							}),
						}],
					};
				},
			},
			getSystemPromptOptions: () => ({ skills }),
			ui: {
				notify(message: string) { notifications.push(message); },
				setStatus(_key: string, message: string | undefined) { statuses.push(message); },
			},
		} as unknown as ExtensionContext;

		await registerExtension()("init", ctx);

		assert.equal(modelCalls, 2);
		const stored = readStoredProfile(paths.global);
		assert.equal(Object.keys(stored.hashes).length, DEFAULT_INIT_BATCH_MAX_SKILLS);
		assert.equal(stored.profile.critical.includes("external-writer"), true);
		assert.deepEqual((stored.profile as unknown as { activation: unknown }).activation, {
			skill_000: { kind: "specialist", tasks: ["software-change"] },
		});
		assert.equal(Object.keys(stored.profile.catalog?.cards ?? {}).length, DEFAULT_INIT_BATCH_MAX_SKILLS);
		assert.equal(notifications.length, 3);
		assert.match(notifications[0], /init starting/);
		assert.match(notifications[1], /aborted/);
		assert.match(notifications[2], /init incomplete.*run \/skill-optimizer init/);
		assert.ok(statuses.some((status) => status?.includes("init 1/2 starting")));
		assert.ok(statuses.some((status) => status?.includes("init 1/2 saved")));
		assert.ok(statuses.some((status) => status?.includes("init 2/2 starting")));
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	}
});

test("init rejects a writer arriving between checkpoint commit and revision refresh", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "sko-init-commit-race-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	const paths = getProfilePaths(root);
	let inserted = false;
	const originalUnlink = fs.unlinkSync;
	const unlink = t.mock.method(fs, "unlinkSync", (path: fs.PathLike) => {
		originalUnlink(path);
		if (String(path) !== `${paths.global}.lock` || inserted) return;
		inserted = true;
		// Deterministically schedule another lock-respecting writer immediately after
		// checkpoint release, before the init caller can read the profile again.
		const current = readStoredProfile(paths.global);
		writeProfileFiles([{
			path: paths.global,
			profile: { ...current.profile, critical: [...current.profile.critical, "external-writer"] },
			skillCount: Object.keys(current.hashes).length,
			hashes: current.hashes,
			expectedRevision: current.revision,
		}], INIT_PROFILE_VERSION);
	});
	syncBuiltinESMExports();
	try {
		const skills = Array.from({ length: DEFAULT_INIT_BATCH_MAX_SKILLS + 1 }, (_, index) => ({
			name: `skill_${index}`, description: `Routing description ${index}`,
			filePath: join(root, `skill_${index}`, "SKILL.md"), baseDir: join(root, `skill_${index}`),
			disableModelInvocation: false, sourceInfo: { scope: "user" },
		})) as unknown as Skill[];
		const notices: string[] = [];
		let calls = 0;
		const ctx = {
			cwd: root, model: { provider: "test", id: "test" },
			modelRegistry: {
				async complete(_model: unknown, request: { messages: Array<{ content: Array<{ text: string }> }> }) {
					calls++;
					const names = (JSON.parse(request.messages[0].content[0].text).skills as Array<{ name: string }>).map(({ name }) => name);
					return { stopReason: "stop", content: [{ type: "text", text: JSON.stringify({
						processedSkills: names,
						catalogCards: Object.fromEntries(names.map((name) => [name, {
							summary: `Provides ${name} capabilities.`, tags: [CATALOG_TAGS[0]!.id],
						}])),
					}) }] };
				},
			},
			getSystemPromptOptions: () => ({ skills }),
			ui: { notify(message: string) { notices.push(message); }, setStatus() {} },
		} as unknown as ExtensionContext;
		await registerExtension()("init", ctx);
		assert.equal(inserted, true);
		assert.equal(calls, 2);
		const stored = readStoredProfile(paths.global);
		assert.ok(stored.profile.critical.includes("external-writer"));
		assert.equal(Object.keys(stored.hashes).length, DEFAULT_INIT_BATCH_MAX_SKILLS);
		assert.ok(notices.some((message) => message.includes("profile changed concurrently")));
	} finally {
		unlink.mock.restore();
		syncBuiltinESMExports();
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	}
});

test("init invalidates stale routing and reports the provider cause when every changed-skill batch fails", async () => {
	const root = mkdtempSync(join(tmpdir(), "sko-init-failed-change-"));
	const cwd = join(root, "project");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	try {
		const paths = getProfilePaths(cwd);
		writeProfileFiles([{
			path: paths.global,
			profile: {
				critical: ["changed_skill"],
				queries: { changed_skill: ["obsolete routing"] },
				clusters: { obsolete: ["changed_skill"] },
				negativeHints: { changed_skill: ["obsolete hint"] },
			},
			skillCount: 1,
			hashes: { changed_skill: hashSkill("changed_skill", "old description") },
			expectedRevision: null,
		}], INIT_PROFILE_VERSION);

		const skill = {
			name: "changed_skill",
			description: "new description",
			filePath: join(root, "skills", "changed_skill", "SKILL.md"),
			baseDir: join(root, "skills", "changed_skill"),
			disableModelInvocation: false,
			sourceInfo: { scope: "user" },
		} as unknown as Skill;
		let modelCalls = 0;
		const notifications: string[] = [];
		const ctx = {
			cwd,
			model: { provider: "test", id: "test" },
			modelRegistry: {
				async complete() {
					modelCalls += 1;
					return {
						stopReason: "error",
						errorMessage: "429: Weekly/Monthly Limit Exhausted",
						content: [],
					};
				},
			},
			getSystemPromptOptions: () => ({ skills: [skill] }),
			ui: {
				notify(message: string) { notifications.push(message); },
				setStatus() {},
			},
		} as unknown as ExtensionContext;

		await registerExtension()("init", ctx);

		assert.equal(modelCalls, 1);
		const stored = readStoredProfile(paths.global);
		assert.deepEqual(stored.hashes, {});
		assert.deepEqual(stored.profile, {
			critical: [],
			queries: {},
			clusters: {},
			negativeHints: {},
		});
		const attemptMessages = notifications.filter((message) => message.startsWith("skill-optimizer: init 1/1 attempt "));
		assert.equal(attemptMessages.length, 1);
		const finalAttempt = attemptMessages[0];
		assert.match(finalAttempt, /429: Weekly\/Monthly Limit Exhausted/);
		assert.doesNotMatch(finalAttempt, /retrying/);
		assert.match(notifications.at(-1) ?? "", /every batch failed.*429: Weekly\/Monthly Limit Exhausted/);
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	}
});

test("explicit init upgrades old routing hints once and persists activation tags", async () => {
	const root = mkdtempSync(join(tmpdir(), "sko-init-tags-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	try {
		const paths = getProfilePaths(root);
		const name = "language-guide";
		const description = "Implement language-specific changes.";
		writeProfileFiles([{
			path: paths.global,
			profile: { critical: [], queries: {}, clusters: {}, negativeHints: {} },
			skillCount: 1, hashes: { [name]: hashSkill(name, description) }, expectedRevision: null,
		}], 4);
		let calls = 0;
		const activation = { [name]: { kind: "specialist", tasks: ["software-change"] } };
		const notifications: string[] = [];
		const ctx = {
			cwd: root, model: { provider: "test", id: "test" },
			modelRegistry: {
				async complete() {
					calls += 1;
					return { stopReason: "stop", content: [{ type: "text", text: JSON.stringify({
						processedSkills: [name],
						catalogCards: { [name]: { summary: "Supports language-specific changes.", tags: [CATALOG_TAGS[0]!.id] } },
						activation,
					}) }] };
				},
			},
			getSystemPromptOptions: () => ({ skills: [{
				name, description, filePath: join(root, "SKILL.md"), baseDir: root,
				disableModelInvocation: false, sourceInfo: { scope: "user" },
			}] }),
			ui: { notify(message: string) { notifications.push(message); }, setStatus() {} },
		} as unknown as ExtensionContext;
		const command = registerExtension();
		await command("", ctx);
		assert.equal(calls, 0, "status cannot silently upgrade a profile with model work");
		await command("init", ctx);
		assert.equal(calls, 1);
		assert.equal(readStoredProfile(paths.global).initVersion, INIT_PROFILE_VERSION);
		assert.deepEqual(readStoredProfile(paths.global).profile.activation, activation);
		assert.equal(readStoredProfile(paths.global).profile.catalog?.cards[name]?.sourceHash, hashSkill(name, description));
		assert.ok(notifications.some((text) => text.startsWith(`skill-optimizer: init done v${INIT_PROFILE_VERSION} `)),
			"completion must report the current init format version");
		await command("init", ctx);
		assert.equal(calls, 1, "already-current init must not regenerate unchanged skills");
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	}
});

test("repeated failed v6 migration preserves unchanged v5 hints until a source change or accepted replacement", async () => {
	const root = mkdtempSync(join(tmpdir(), "sko-init-preserve-v5-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	try {
		const paths = getProfilePaths(root);
		const name = "legacy-skill";
		const description = "Existing v5 skill description";
		let currentDescription = description;
		let calls = 0;
		let succeed = false;
		const legacyProfile: SkillOptimizerProfile = {
			critical: [name],
			queries: { [name]: ["old useful query"] },
			clusters: { existing: [name] },
			negativeHints: { [name]: ["old false positive"] },
			activation: { [name]: { kind: "specialist", tasks: ["software-change"] } },
		};
		writeProfileFiles([{
			path: paths.global,
			profile: legacyProfile,
			skillCount: 1,
			hashes: { [name]: hashSkill(name, description) },
			expectedRevision: null,
		}], 5);
		const notifications: string[] = [];
		const ctx = {
			cwd: root,
			model: { provider: "test", id: "test" },
			modelRegistry: {
				async complete() {
					calls += 1;
					if (succeed) return { stopReason: "stop", content: [{ type: "text", text: JSON.stringify({
						processedSkills: [name],
						queries: { [name]: ["new useful query"] },
						catalogCards: { [name]: { summary: "Current distinguishing capabilities.", tags: [CATALOG_TAGS[0]!.id] } },
					}) }] };
					return { stopReason: "error", errorMessage: "temporary network failure", content: [] };
				},
			},
			getSystemPromptOptions: () => ({ skills: [{
				name, description: currentDescription, filePath: join(root, "SKILL.md"), baseDir: root,
				disableModelInvocation: false, sourceInfo: { scope: "user" },
			}] }),
			ui: { notify(message: string) { notifications.push(message); }, setStatus() {} },
		} as unknown as ExtensionContext;

		const command = registerExtension();
		for (let attempt = 1; attempt <= 2; attempt++) {
			await command("init", ctx);
			const stored = readStoredProfile(paths.global);
			assert.deepEqual(stored.profile, legacyProfile, `failed migration ${attempt} must preserve every existing hint`);
			assert.deepEqual(stored.hashes, { [name]: hashSkill(name, description) },
				"retain the known unchanged source identity without inventing a catalog card");
			assert.equal(stored.profile.catalog, undefined);
			assert.equal(calls, attempt * 2, "a missing catalog card must still retry despite its known source hash");
			assert.ok(notifications.at(-1)?.includes("every batch failed"));
		}

		currentDescription = "Changed v6 skill description";
		await command("init", ctx);
		const changed = readStoredProfile(paths.global);
		assert.deepEqual(changed.profile, { critical: [], queries: {}, clusters: {}, negativeHints: {} },
			"a real source change must invalidate stale routing even if its replacement fails");
		assert.deepEqual(changed.hashes, {}, "a failed changed source must not advance its hash");
		assert.equal(calls, 6);

		succeed = true;
		await command("init", ctx);
		const accepted = readStoredProfile(paths.global);
		assert.deepEqual(accepted.hashes, { [name]: hashSkill(name, currentDescription) });
		assert.deepEqual(accepted.profile.queries, { [name]: ["new useful query"] });
		assert.equal(accepted.profile.catalog?.cards[name]?.sourceHash, hashSkill(name, currentDescription));
		assert.equal(calls, 7, "the valid replacement is accepted in one provider call");
		await command("init", ctx);
		assert.equal(calls, 7, "the accepted catalog stays current without additional provider calls");
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	}
});

test("init removes retired owners during upgrades and repairs a leftover card without a hash", async () => {
	const root = mkdtempSync(join(tmpdir(), "sko-init-retired-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	try {
		const paths = getProfilePaths(root);
		const current = { name: "article-editing", description: "Check article structure and revise prose." };
		const retired = { name: "legacy-layout", description: "Prepare old layout files." };
		const currentHash = hashSkill(current.name, current.description);
		const retiredHash = hashSkill(retired.name, retired.description);
		const currentCard = { summary: current.description, tags: ["documentation"] };
		const retiredCard = { summary: retired.description, tags: ["documentation"], sourceHash: retiredHash };
		writeProfileFiles([{
			path: paths.global,
			profile: {
				critical: [retired.name], queries: { [retired.name]: ["previous guide"] }, clusters: {}, negativeHints: {},
				catalog: { version: 1, cards: { [retired.name]: retiredCard } },
			},
			skillCount: 2,
			hashes: { [current.name]: currentHash, [retired.name]: retiredHash },
			expectedRevision: null,
		}], INIT_PROFILE_VERSION - 1);
		let calls = 0;
		const ctx = {
			cwd: root, model: { provider: "test", id: "test" },
			modelRegistry: {
				async complete() {
					calls += 1;
					return { stopReason: "stop", content: [{ type: "text", text: JSON.stringify({
						processedSkills: [current.name], catalogCards: { [current.name]: currentCard },
					}) }] };
				},
			},
			getSystemPromptOptions: () => ({ skills: [{
				...current, filePath: join(root, "SKILL.md"), baseDir: root,
				disableModelInvocation: false, sourceInfo: { scope: "user" },
			}] }),
			ui: { notify() {}, setStatus() {} },
		} as unknown as ExtensionContext;
		const command = registerExtension();
		const assertCurrent = () => {
			const stored = readStoredProfile(paths.global);
			assert.deepEqual(stored.hashes, { [current.name]: currentHash });
			assert.deepEqual(stored.profile.critical, []);
			assert.deepEqual(stored.profile.queries, {});
			assert.deepEqual(Object.keys(stored.profile.catalog!.cards), [current.name]);
			const readiness = buildInitReadiness({
				scopeKey: paths.global, initVersion: INIT_PROFILE_VERSION,
				global: { stored, skills: [current] },
			});
			assert.equal(readiness.status, "current");
			return stored;
		};

		await command("init --prune", ctx);
		assert.equal(calls, 1);
		const stored = assertCurrent();
		writeProfileFiles([{
			path: paths.global,
			profile: { ...stored.profile, catalog: {
				version: 1, cards: { ...stored.profile.catalog!.cards, [retired.name]: retiredCard },
			} },
			skillCount: 1, hashes: stored.hashes, expectedRevision: stored.revision,
		}], INIT_PROFILE_VERSION);

		await command("init --prune", ctx);
		assert.equal(calls, 1, "orphaned cards can be repaired from source ownership without regenerating valid cards");
		assertCurrent();
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	}
});

test("init resumes 275 missing cards, recovers smaller batches, and preserves the 80 completed owners", async () => {
	const root = mkdtempSync(join(tmpdir(), "sko-init-resume-355-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	try {
		const paths = getProfilePaths(root);
		const skills = Array.from({ length: 355 }, (_, index) => ({
			name: `skill_${String(index).padStart(3, "0")}`,
			description: `Complete original description ${index}: 日本語; quotes " and newline\nremain intact.`,
			filePath: join(root, "skills", `skill_${index}`, "SKILL.md"),
			baseDir: join(root, "skills", `skill_${index}`),
			disableModelInvocation: false,
			sourceInfo: { scope: "user" },
		})) as unknown as Skill[];
		const card = (skill: Skill) => ({ summary: `Provides ${skill.name} capabilities.`, tags: [CATALOG_TAGS[0]!.id] });
		const existing = skills.slice(0, 80);
		writeProfileFiles([{
			path: paths.global,
			profile: {
				critical: [existing[0]!.name],
				queries: Object.fromEntries(existing.map(({ name }) => [name, ["Previously verified profile query"]])),
				clusters: {}, negativeHints: {},
				catalog: { version: 1, cards: Object.fromEntries(existing.map((skill) => [skill.name, {
					...card(skill), sourceHash: hashSkill(skill.name, skill.description),
				}])) },
			},
			skillCount: 355,
			hashes: Object.fromEntries(existing.map((skill) => [skill.name, hashSkill(skill.name, skill.description)])),
			expectedRevision: null,
		}], INIT_PROFILE_VERSION);
		const before = readStoredProfile(paths.global);
		const notifications: string[] = [];
		const requests: Array<{ skills: Array<{ name: string; description: string }>; retryFeedback?: string }> = [];
		const statuses: Array<string | undefined> = [];
		const ctx = {
			cwd: root, model: { provider: "test", id: "test" },
			modelRegistry: {
				async complete(_model: unknown, request: { systemPrompt: string; messages: Array<{ content: Array<{ text: string }> }> }) {
					const body = JSON.parse(request.messages[0]!.content[0]!.text) as typeof requests[number];
					requests.push(body);
					assert.ok(body.skills.length <= 20, "init must bound the per-response skill count");
					for (const skill of body.skills) {
						assert.ok(!existing.some(({ name }) => name === skill.name), "completed owners cannot be regenerated");
						assert.equal(skill.description, skills.find(({ name }) => name === skill.name)!.description);
					}
					const invalid = body.skills.length > 10;
					return { stopReason: "stop", content: [{ type: "text", text: JSON.stringify({
						processedSkills: body.skills.map(({ name }) => name),
						catalogCards: invalid ? {} : Object.fromEntries(body.skills.map((skill) => [skill.name, card(skill as Skill)])),
					}) }] };
				},
			},
			getSystemPromptOptions: () => ({ skills }),
			ui: { notify(message: string) { notifications.push(message); }, setStatus(_key: string, text: string | undefined) { statuses.push(text); } },
		} as unknown as ExtensionContext;
		const command = registerExtension();
		await command("init", ctx);
		const stored = readStoredProfile(paths.global);
		assert.equal(Object.keys(stored.hashes).length, 355);
		assert.equal(Object.keys(stored.profile.catalog!.cards).length, 355);
		for (const { name } of existing) {
			assert.deepEqual(stored.profile.catalog!.cards[name], before.profile.catalog!.cards[name]);
			assert.deepEqual(stored.profile.queries[name], before.profile.queries[name]);
		}
		assert.deepEqual(stored.profile.critical, before.profile.critical);
		assert.ok(requests.some(({ retryFeedback }) => retryFeedback?.includes("missing or invalid semantic catalog cards")));
		assert.ok(statuses.some((text) => text?.includes("splitting")));
		assert.match(notifications.at(-1)!, /init done.*retry 0/);
		const callCount = requests.length;
		await command("init", ctx);
		assert.equal(requests.length, callCount, "a complete resumed init must remain current without model calls");
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	}
});
