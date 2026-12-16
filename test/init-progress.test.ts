import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { createInitProgress, showInitSuccess } from "../src/init-progress.ts";

const options = { total: 275, startedAt: 0, catalogTotal: 355, model: "test/provider-model" };
function fixture(context: TestContext, overrides: Partial<typeof options> = {}) {
	context.mock.timers.enable({ apis: ["setInterval", "Date"], now: 0 });
	const updates: Array<{ key: string; lines: string[] | undefined; placement: string | undefined }> = [];
	const progress = createInitProgress({
		setWidget(key, lines, settings) {
			assert.ok(lines === undefined || Array.isArray(lines));
			updates.push({ key, lines: lines === undefined ? undefined : [...lines], placement: settings?.placement });
		},
	}, { ...options, ...overrides });
	const text = () => updates.at(-1)?.lines?.join("\n") ?? "";
	return { progress, updates, text };
}

test("init progress immediately shows a real task widget with initial coverage and cancellation", (context) => {
	const { progress, updates, text } = fixture(context);
	assert.equal(updates.length, 1);
	assert.equal(updates[0]?.key, "skill-optimizer-init");
	assert.equal(updates[0]?.placement, "aboveEditor");
	assert.match(text(), /0%/);
	assert.match(text(), /0\/275/);
	assert.match(text(), /80\/355/);
	assert.match(text(), /test\/provider-model/);
	assert.match(text(), /\/skill-optimizer cancel/);
	assert.doesNotMatch(text(), /subagent|persona-agents/);
	progress.dispose();
});

test("init heartbeat keeps a waiting provider visible without inventing percentage progress", (context) => {
	const { progress, updates, text } = fixture(context);
	progress.startAttempt("1/14.2", 2);
	assert.match(text(), /1\/14\.2/);
	assert.match(text(), /try 2/);
	assert.match(text(), /waiting/i);
	progress.activity("start");
	for (let second = 0; second < 5; second++) context.mock.timers.tick(1_000);
	assert.match(text(), /waiting/);
	assert.doesNotMatch(text(), /provider connected/);
	assert.match(text(), /0%/);
	assert.match(text(), /0\/275/);
	assert.match(text(), /5s/);
	assert.doesNotMatch(text(), /quiet/);
	context.mock.timers.tick(10_000);
	assert.match(text(), /quiet 15s/);
	progress.activity("text");
	context.mock.timers.tick(1_000);
	assert.doesNotMatch(text(), /quiet/);
	assert.ok(updates.length >= 6, "a heartbeat must repaint elapsed/provider age while the request is silent");
	progress.dispose();
});

test("stream chunks update the phase without causing a redraw per chunk", (context) => {
	const { progress, updates, text } = fixture(context);
	progress.startAttempt("1/14", 1);
	const beforeChunks = updates.length;
	for (let chunk = 0; chunk < 2_000; chunk++) progress.activity("thinking");
	assert.equal(updates.length, beforeChunks);
	context.mock.timers.tick(1_000);
	assert.equal(updates.length, beforeChunks + 1);
	assert.match(text(), /thinking/i);
	assert.doesNotMatch(text(), /chars/);
	for (let chunk = 0; chunk < 2_000; chunk++) progress.activity("text");
	assert.equal(updates.length, beforeChunks + 1);
	context.mock.timers.tick(1_000);
	assert.equal(updates.length, beforeChunks + 2);
	assert.match(text(), /generating/i);
	assert.doesNotMatch(text(), /chars/);
	assert.match(text(), /0%/);
	progress.dispose();
});

test("only committed skills advance percentage and coverage, monotonically within the target", (context) => {
	const { progress, text } = fixture(context, { total: 4, catalogTotal: 10 });
	progress.startAttempt("1/1", 1);
	progress.activity("text");
	context.mock.timers.tick(1_000);
	assert.match(text(), /0%/);
	progress.saved(1);
	assert.match(text(), /25%/);
	assert.match(text(), /1\/4/);
	assert.match(text(), /7\/10/);
	progress.saved(0);
	assert.match(text(), /25%/);
	progress.saved(99);
	assert.match(text(), /100%/);
	assert.match(text(), /4\/4/);
	assert.match(text(), /10\/10/);
	progress.dispose();
});

test("a long init leaves only a brief one-line result which clears exactly once", (context) => {
	context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 307_000 });
	const widgets: (string[] | undefined)[] = [];
	const dismiss = showInitSuccess({
		setWidget(_key, lines) {
			assert.ok(lines === undefined || Array.isArray(lines));
			widgets.push(lines);
		},
	}, { total: 451, added: 2, updated: 3, removed: 1, scopeRepair: false }, 0);
	assert.deepEqual(widgets, [["skill-optimizer · 451 skills ready · +2 ~3 -1 · 5m 07s"]]);
	context.mock.timers.tick(2_999);
	assert.equal(widgets.length, 1);
	context.mock.timers.tick(1);
	dismiss();
	assert.equal(widgets.length, 2);
	assert.equal(widgets.at(-1), undefined);
});

test("init success distinguishes unchanged results and scope repair", (context) => {
	context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
	const widgets: (string[] | undefined)[] = [];
	const ui = {
		setWidget(_key: string, lines: unknown) {
			assert.ok(lines === undefined || Array.isArray(lines));
			widgets.push(lines);
		},
	};
	showInitSuccess(ui, { total: 4, added: 0, updated: 0, removed: 0, scopeRepair: false }, 0);
	assert.deepEqual(widgets.at(-1), ["skill-optimizer · 4 skills ready · already current"]);
	showInitSuccess(ui, { total: 4, added: 0, updated: 0, removed: 0, scopeRepair: true }, 0);
	assert.deepEqual(widgets.at(-1), ["skill-optimizer · 4 skills ready · scope repaired"]);
	showInitSuccess(ui, { total: 4, added: 0, updated: 0, removed: 1, scopeRepair: true }, 0);
	assert.deepEqual(widgets.at(-1), ["skill-optimizer · 4 skills ready · +0 ~0 -1"]);
});

test("a retry resets the quiet indicator and the previous stream phase", (context) => {
	const { progress, text } = fixture(context);
	progress.startAttempt("1/14", 1);
	progress.activity("text");
	context.mock.timers.tick(16_000);
	assert.match(text(), /generating · quiet 16s/);
	progress.startAttempt("1/14.1", 2);
	assert.match(text(), /try 2/);
	assert.match(text(), /waiting/);
	assert.doesNotMatch(text(), /quiet|generating/);
	progress.dispose();
});

test("dispose during a request clears its heartbeat and ignores every late update", (context) => {
	const { progress, updates } = fixture(context);
	assert.equal(updates.length, 1);
	progress.startAttempt("1/14", 1);
	progress.dispose();
	const count = updates.length;
	assert.equal(updates.at(-1)?.lines, undefined);
	progress.activity("thinking");
	progress.startAttempt("late", 2);
	progress.saved(20);
	context.mock.timers.tick(60_000);
	assert.equal(updates.length, count);
});

test("init widgets bound and sanitize model and batch labels before rendering", (context) => {
	const unsafe = `bad\n\u001b[31m\u202e\ud800${"x".repeat(2_000)}`;
	const { progress, text } = fixture(context, { model: unsafe });
	progress.startAttempt(unsafe, 1);
	const rendered = text();
	assert.match(rendered, /batch bad/);
	assert.match(rendered, /bad/);
	assert.ok(rendered.length < 180);
	assert.doesNotMatch(rendered.replaceAll("\n", ""), /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u);
	assert.doesNotMatch(rendered, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
	progress.dispose();
});

test("an unavailable cosmetic UI can recover on heartbeat without interrupting init", (context) => {
	context.mock.timers.enable({ apis: ["setInterval", "Date"], now: 0 });
	let calls = 0;
	let rendered: string[] | undefined;
	const progress = createInitProgress({
		setWidget(_key, lines) {
			calls++;
			if (calls === 1) throw new Error("UI temporarily unavailable");
			assert.ok(lines === undefined || Array.isArray(lines));
			rendered = lines;
		},
	}, options);
	assert.equal(calls, 1);
	context.mock.timers.tick(1_000);
	assert.equal(calls, 2);
	assert.match(rendered?.join("\n") ?? "", /0%/);
	progress.dispose();
	const count = calls;
	context.mock.timers.tick(60_000);
	assert.equal(calls, count);
	progress.dispose();
	assert.equal(rendered, undefined);
});
