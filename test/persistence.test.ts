import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import {
	ConcurrentFileUpdateError,
	cleanupTemporaryOutputs,
	DEFAULT_OUTPUT_ARCHIVE_TTL_MS,
	loadStatsSnapshot,
	loadUsageFile,
	pruneUsageFile,
	readStoredProfile,
	removeAbandonedTemporaries,
	resolveTemporaryOutput,
	saveStatsDeltas,
	saveTemporaryOutput,
	saveUsageDelta,
	writeProfileFiles,
	withFileLocks,
} from "../src/persistence.ts";
import { EMPTY_PROFILE } from "../src/profile.ts";
import { EMPTY_EXTRACTION_TELEMETRY, EMPTY_SAVINGS } from "../src/stats.ts";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "skill-optimizer-test-"));
}

function withArchiveTempDirectory<T>(directory: string, run: () => T): T {
	const keys = ["TEMP", "TMP", "TMPDIR"] as const;
	const previous = keys.map((key) => process.env[key]);
	try {
		for (const key of keys) process.env[key] = directory;
		return run();
	} finally {
		keys.forEach((key, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		});
	}
}

function archiveNamespace(): string {
	const uid = process.geteuid?.();
	return uid === undefined ? "pi-skill-optimizer" : `pi-skill-optimizer-${uid}`;
}

function waitUntil(condition: () => boolean, timeoutMs = 10_000): void {
	const deadline = Date.now() + timeoutMs;
	const wait = new Int32Array(new SharedArrayBuffer(4));
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error("timed out waiting for child-process barrier");
		Atomics.wait(wait, 0, 0, 10);
	}
}

test("a stale timestamp cannot steal a lock from a live owner", () => {
	const directory = tempDir();
	try {
		const path = join(directory, "slow-write.json");
		withFileLocks([path], () => {
			const old = new Date(Date.now() - 60_000);
			utimesSync(`${path}.lock`, old, old);
			assert.throws(() => withFileLocks([path], () => assert.fail("stole a live owner's lock")), /timed out waiting for file lock/);
			assert.ok(existsSync(`${path}.lock`));
		});
		assert.equal(existsSync(`${path}.lock`), false);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

function deadPid(): number {
	const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8", windowsHide: true });
	assert.equal(child.status, 0);
	return Number(child.stdout);
}

/** What this process writes after its PID, time and random part. */
function lockHost(directory: string): string {
	const path = join(directory, "probe.json");
	return withFileLocks([path], () => readFileSync(`${path}.lock`, "utf8")).split(":").slice(3).join(":");
}

test("a lock left by a killed local process is recovered at once, one from another host is not", () => {
	const directory = tempDir();
	try {
		const path = join(directory, "abandoned.json"), pid = deadPid();
		const old = new Date(Date.now() - 2 * 60 * 60_000);
		// Before 3.4 a lock named no host. It may belong to a container this process cannot see into.
		writeFileSync(`${path}.lock`, `${pid}:1:abc123`);
		assert.throws(() => withFileLocks([path], () => assert.fail("took a recent lock of unknown origin")), /timed out waiting/);
		for (const record of [`${pid}:1:abc123`, `${pid}:1:abc123:${lockHost(directory)}`]) {
			writeFileSync(`${path}.lock`, record, "utf8");
			if (record.split(":").length === 3) utimesSync(`${path}.lock`, old, old);
			const started = performance.now();
			saveUsageDelta(path, { survived: { count: 1, lastUsed: 1 } });
			assert.ok(performance.now() - started < 200, "recovery does not wait for the contention timeout");
		}
		assert.equal(loadUsageFile(path).survived?.count, 2);
		assert.deepEqual(readdirSync(directory), ["abandoned.json"]);
		const foreign = `${pid}:1:abc123:${hostname()} in another container`;
		writeFileSync(`${path}.lock`, foreign, "utf8");
		assert.throws(() => withFileLocks([path], () => assert.fail("stole another host's lock")), /remove the lock file/i);
		assert.equal(readFileSync(`${path}.lock`, "utf8"), foreign);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a recovery already claimed by a live process is left to it; an abandoned claim is not in the way", () => {
	const directory = tempDir();
	try {
		const path = join(directory, "claimed.json"), pid = deadPid(), lock = `${pid}:1:abc123:${lockHost(directory)}`;
		const claim = (owner: number): string => join(directory, `claimed.json.lock.claim-${owner}-${"a".repeat(24)}`);
		writeFileSync(`${path}.lock`, lock, "utf8");
		writeFileSync(claim(process.pid), "");
		assert.throws(() => withFileLocks([path], () => assert.fail("two recoveries ran together")), /timed out waiting/);
		assert.equal(readFileSync(`${path}.lock`, "utf8"), lock);
		unlinkSync(claim(process.pid));
		writeFileSync(claim(pid), "");
		assert.throws(() => withFileLocks([path], () => assert.fail("another container may be recovering")), /timed out waiting/);
		assert.ok(existsSync(claim(pid)), "a fresh claim is never removed, even if its process is not visible here");
		const old = new Date(Date.now() - 2 * 60 * 60_000);
		utimesSync(claim(pid), old, old);
		assert.equal(withFileLocks([path], () => "recovered"), "recovered");
		assert.deepEqual(readdirSync(directory), []);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a lock that changes hands while its recovery is being claimed stays with the new owner", (t) => {
	const directory = tempDir();
	try {
		const path = join(directory, "successor.json"), lock = `${path}.lock`;
		const host = lockHost(directory), successor = `${process.pid}:2:def456:${host}`;
		writeFileSync(lock, `${deadPid()}:1:abc123:${host}`);
		const write = fs.writeFileSync;
		const spy = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
			write(...args);
			if (String(args[0]).includes(".claim-")) write(lock, successor);
		});
		syncBuiltinESMExports();
		try { assert.throws(() => withFileLocks([path], () => assert.fail("removed a successor's lock")), /timed out waiting/); }
		finally { spy.mock.restore(); syncBuiltinESMExports(); }
		assert.equal(readFileSync(lock, "utf8"), successor);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a lock another process is deleting is contention, not a failure", { skip: process.platform !== "win32" }, (t) => {
	const directory = tempDir();
	try {
		const path = join(directory, "busy.json");
		writeFileSync(`${path}.lock`, `${deadPid()}:1:abc123:${lockHost(directory)}`);
		const busy = () => Object.assign(new Error("in use"), { code: "EPERM" });
		const read = fs.readFileSync, link = fs.linkSync;
		let reads = 0, links = 0;
		const spies = [
			t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => { if (String(args[0]).endsWith(".lock") && reads++ === 0) throw busy(); return read(...args); }),
			t.mock.method(fs, "linkSync", (...args: Parameters<typeof link>) => { if (links++ === 0) throw busy(); return link(...args); }),
		];
		syncBuiltinESMExports();
		try { assert.equal(withFileLocks([path], () => "recovered"), "recovered"); }
		finally { for (const spy of spies) spy.mock.restore(); syncBuiltinESMExports(); }
		assert.ok(reads > 1 && links > 1);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a stale malformed lock times out even with a frozen wall clock", () => {
	const directory = tempDir();
	try {
		const path = join(directory, "corrupt.json");
		writeFileSync(`${path}.lock`, "", "utf8");
		const old = new Date(Date.now() - 60_000);
		utimesSync(`${path}.lock`, old, old);
		const persistenceUrl = new URL("../src/persistence.ts", import.meta.url).href;
		const childScript = `
			import assert from "node:assert/strict";
			import { withFileLocks } from ${JSON.stringify(persistenceUrl)};
			Date.now = () => 1_000;
			assert.throws(
				() => withFileLocks([${JSON.stringify(path)}], () => assert.fail("must fail closed on malformed lock")),
				/confirm no optimizer process is using it.*remove the lock file/i,
			);
		`;
		const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript], {
			encoding: "utf8", timeout: 5_000, windowsHide: true,
		});
		assert.ifError(child.error);
		assert.equal(child.status, 0, child.stderr);
		assert.equal(readFileSync(`${path}.lock`, "utf8"), "");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a published lock always contains a complete owner record", () => {
	const directory = tempDir();
	try {
		const path = join(directory, "complete.json");
		withFileLocks([path], () => {
			assert.match(readFileSync(`${path}.lock`, "utf8"), new RegExp(`^${process.pid}:\\d+:[a-f0-9]{24}:.+$`));
		});
		assert.equal(existsSync(`${path}.lock`), false);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a process crash before writing the owner record never publishes an empty lock", () => {
	const directory = tempDir();
	try {
		const path = join(directory, "crash-before-owner.json");
		const persistenceUrl = pathToFileURL(join(process.cwd(), "src", "persistence.ts")).href;
		const childScript = [
			'import fs from "node:fs";',
			'import { syncBuiltinESMExports } from "node:module";',
			`const persistence = await import(${JSON.stringify(persistenceUrl)});`,
			'fs.writeFileSync = () => process.exit(73);',
			"syncBuiltinESMExports();",
			`persistence.withFileLocks([${JSON.stringify(path)}], () => {});`,
		].join("\n");
		const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript], {
			cwd: process.cwd(),
			encoding: "utf8",
			windowsHide: true,
		});
		assert.equal(child.status, 73, child.stderr);
		assert.equal(existsSync(`${path}.lock`), false, "the incomplete owner record must never be published");
		saveUsageDelta(path, { afterCrash: { count: 1, lastUsed: 1 } });
		assert.deepEqual(loadUsageFile(path), { afterCrash: { count: 1, lastUsed: 1 } });
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("cross-process writers preserve every additive usage delta behind a start barrier", async () => {
	const directory = tempDir();
	const path = join(directory, "concurrent-usage.json");
	const gatePath = join(directory, "go");
	const persistenceUrl = pathToFileURL(join(process.cwd(), "src", "persistence.ts")).href;
	const workerCount = 3;
	const iterations = 10;
	const deadlineAt = Date.now() + 10_000;
	const children: ReturnType<typeof spawn>[] = [];
	const exits: Array<Promise<{ code: number | null; stderr: string }>> = [];
	try {
		for (let worker = 0; worker < workerCount; worker++) {
			const readyPath = join(directory, `ready-${worker}`);
			const script = [
				'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
				`const persistence = await import(${JSON.stringify(persistenceUrl)});`,
				`const path = ${JSON.stringify(path)};`,
				`const gatePath = ${JSON.stringify(gatePath)};`,
				`const workerId = ${worker};`,
				`writeFileSync(${JSON.stringify(readyPath)}, "ready");`,
				"const wait = new Int32Array(new SharedArrayBuffer(4));",
				`const readyDeadlineAt = ${deadlineAt};`,
				"while (!existsSync(gatePath)) {",
				"if (Date.now() >= readyDeadlineAt) throw new Error(\"writer start barrier exceeded shared deadline\");",
				"Atomics.wait(wait, 0, 0, 10);",
				"}",
				"const deadlineAt = Number(readFileSync(gatePath, \"utf8\"));",
				"if (!Number.isSafeInteger(deadlineAt)) throw new Error(\"invalid shared deadline in writer barrier\");",
				`for (let i = 0; i < ${iterations}; i++) {`,
				"let retries = 0;",
				"while (true) {",
				"if (Date.now() >= deadlineAt) throw new Error(\"worker \" + workerId + \" exceeded shared deadline before update \" + i + \" (lock retries: \" + retries + \")\");",
				"try { persistence.saveUsageDelta(path, { shared: { count: 1, lastUsed: i + 1 } }); break; }",
				"catch (error) {",
				"if (!(error instanceof Error) || !error.message.startsWith(\"timed out waiting for file lock:\")) throw error;",
				"retries++;",
				"if (Date.now() >= deadlineAt) throw new Error(\"worker \" + workerId + \" exhausted shared deadline after lock retries: \" + error.message);",
				"Atomics.wait(wait, 0, 0, 5 + workerId * 5);",
				"}",
				"}",
				"}",
			].join("\n");
			const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
				cwd: process.cwd(),
				windowsHide: true,
				stdio: ["ignore", "ignore", "pipe"],
			});
			children.push(child);
			exits.push(new Promise((resolve, reject) => {
				let stderr = "";
				child.stderr?.setEncoding("utf8");
				child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
				child.once("error", reject);
				child.once("close", (code) => resolve({ code, stderr }));
			}));
		}
		waitUntil(
			() => Array.from({ length: workerCount }, (_, worker) => existsSync(join(directory, `ready-${worker}`))).every(Boolean),
			Math.max(1, deadlineAt - Date.now()),
		);
		writeFileSync(`${path}.lock`, `${deadPid()}:1:abc123:${lockHost(directory)}`); // every writer races to recover it
		writeFileSync(gatePath, String(deadlineAt));
		const outcomes = await Promise.all(exits);
		for (const [worker, outcome] of outcomes.entries()) {
			assert.equal(outcome.code, 0, `worker ${worker} exited ${outcome.code}; stderr:\n${outcome.stderr}`);
		}
		assert.deepEqual(loadUsageFile(path), { shared: { count: workerCount * iterations, lastUsed: iterations } });
	} finally {
		if (!existsSync(gatePath)) writeFileSync(gatePath, String(deadlineAt));
		for (const child of children) {
			if (child.exitCode === null && child.signalCode === null) child.kill();
		}
		await Promise.allSettled(exits);
		rmSync(directory, { recursive: true, force: true });
	}
});

test("profile writes reject stale snapshots instead of replacing newer data", () => {
	const dir = tempDir();
	try {
		const path = join(dir, "profile.json");
		const empty = readStoredProfile(path);
		const committed = writeProfileFiles([{
			path,
			profile: { ...EMPTY_PROFILE, critical: ["first"] },
			skillCount: 1,
			hashes: { first: "one" },
			expectedRevision: empty.revision,
		}], 3, 1_700_000_000_000);
		assert.equal(committed.get(path), readStoredProfile(path).revision);
		assert.throws(() => writeProfileFiles([{
			path,
			profile: { ...EMPTY_PROFILE, critical: ["stale"] },
			skillCount: 1,
			hashes: { stale: "two" },
			expectedRevision: empty.revision,
		}], 3), ConcurrentFileUpdateError);
		const stored = readStoredProfile(path);
		assert.deepEqual(stored.profile.critical, ["first"]);
		assert.deepEqual(stored.hashes, { first: "one" });
		assert.equal(stored.initVersion, 3);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a failed second profile replacement restores the first scope byte-for-byte", (t) => {
	const dir = tempDir();
	const global = join(dir, "global.json");
	const project = join(dir, "project.json");
	const original = '{"critical":["retain-me"],"extra":42}\r\n';
	writeFileSync(global, original);
	const rename = fs.renameSync;
	const stub = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (String(to) === project) throw new Error("project replacement failed");
		rename(from, to);
	});
	syncBuiltinESMExports();
	try {
		const write = { profile: EMPTY_PROFILE, hashes: {}, skillCount: 0 };
		assert.throws(() => writeProfileFiles([
			{ ...write, path: global, expectedRevision: readStoredProfile(global).revision },
			{ ...write, path: project, expectedRevision: null },
		], 6), /project replacement failed/);
		assert.equal(readFileSync(global, "utf8"), original);
		assert.deepEqual(readdirSync(dir), ["global.json"]);
	} finally {
		stub.mock.restore();
		syncBuiltinESMExports();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a profile revision binds the actual file bytes before UTF-8 decoding", () => {
	const dir = tempDir();
	try {
		const path = join(dir, "profile.json");
		const profileBytes = (byte: number) => Buffer.concat([
			Buffer.from('{"editorNote":"'), Buffer.from([byte]), Buffer.from('"}'),
		]);
		const first = profileBytes(0xff);
		const updated = profileBytes(0xfe);
		assert.equal(first.toString("utf8"), updated.toString("utf8"), "decoding loses the byte-level difference");
		writeFileSync(path, first);
		const { revision } = readStoredProfile(path);
		writeFileSync(path, updated);
		assert.throws(() => writeProfileFiles([{
			path, profile: EMPTY_PROFILE, skillCount: 0, hashes: {}, expectedRevision: revision,
		}], 3), ConcurrentFileUpdateError);
		assert.deepEqual(readFileSync(path), updated);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("stored skill hashes preserve an own __proto__ key without mutating the prototype", () => {
	const dir = tempDir();
	try {
		const path = join(dir, "profile.json");
		writeFileSync(path, '{"skillHashes":{"__proto__":"preserved","constructor":"ordinary"}}', "utf8");
		const hashes = readStoredProfile(path).hashes;
		assert.equal(Object.hasOwn(hashes, "__proto__"), true);
		assert.equal(hashes.__proto__, "preserved");
		assert.equal(hashes.constructor, "ordinary");
		assert.equal(Object.getPrototypeOf(hashes), Object.prototype);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("usage and stats persistence merge deltas into the latest locked snapshot", () => {
	const dir = tempDir();
	try {
		const usagePath = join(dir, "usage.json");
		const statsPath = join(dir, "stats.json");
		saveUsageDelta(usagePath, { alpha: { count: 2, lastUsed: 100 } });
		saveUsageDelta(usagePath, { alpha: { count: 1, lastUsed: 200 }, beta: { count: 1, lastUsed: 150 } });
		assert.deepEqual(loadUsageFile(usagePath), {
			alpha: { count: 3, lastUsed: 200 },
			beta: { count: 1, lastUsed: 150 },
		});
		saveStatsDeltas(statsPath, { skills: 10, tools: 2, output: 0 }, EMPTY_EXTRACTION_TELEMETRY);
		saveStatsDeltas(
			statsPath,
			{ skills: 3, tools: 0, output: 7 },
			{ attempts: 2, accepted: 1, fallbackEvidence: 1, fallbackSavings: 0, fallbackError: 0 },
		);
		assert.deepEqual(loadStatsSnapshot(statsPath).savings, { skills: 13, tools: 2, output: 7 });
		assert.deepEqual(loadStatsSnapshot(statsPath).extraction, { attempts: 2, accepted: 1, fallbackEvidence: 1, fallbackSavings: 0, fallbackError: 0 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("provider cache deltas atomically migrate v2 stats to v3", () => {
	const dir = tempDir();
	try {
		const path = join(dir, "stats.json");
		writeFileSync(path, JSON.stringify({
			version: 2,
			updatedAt: "2024-01-01T00:00:00.000Z",
			lifetime: { skills: 10, tools: 2, output: 3 },
			extraction: { attempts: 2, accepted: 1, fallbackEvidence: 1, fallbackSavings: 0, fallbackError: 0 },
		}), "utf8");
		assert.deepEqual(loadStatsSnapshot(path).cache, { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalCost: 0 });
		saveStatsDeltas(path, EMPTY_SAVINGS, EMPTY_EXTRACTION_TELEMETRY, { requests: 1, input: 100, output: 20, cacheRead: 70, cacheWrite: 10, totalCost: 0.01 });
		saveStatsDeltas(path, EMPTY_SAVINGS, EMPTY_EXTRACTION_TELEMETRY, { requests: 1, input: 50, output: 5, cacheRead: 40, cacheWrite: 0, totalCost: 0.0025 });
		assert.deepEqual(loadStatsSnapshot(path), {
			savings: { skills: 10, tools: 2, output: 3 },
			extraction: { attempts: 2, accepted: 1, fallbackEvidence: 1, fallbackSavings: 0, fallbackError: 0 },
			cache: { requests: 2, input: 150, output: 25, cacheRead: 110, cacheWrite: 10, totalCost: 0.0125 },
		});
		assert.equal((JSON.parse(readFileSync(path, "utf8")) as { version: number }).version, 3);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a full history makes room for the skill just used and drops the weakest older one", () => {
	const dir = tempDir();
	try {
		const path = join(dir, "usage.json");
		saveUsageDelta(path, { strong: { count: 9, lastUsed: 100 }, weak: { count: 2, lastUsed: 100 } });
		const saved = saveUsageDelta(path, { fresh: { count: 1, lastUsed: 200 } }, { maxEntries: 2, staleDays: 0 });
		assert.deepEqual(Object.keys(saved).sort(), ["fresh", "strong"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a bare legacy savings file is not read as provider tokens", () => {
	const dir = tempDir();
	try {
		const path = join(dir, "stats.json");
		writeFileSync(path, JSON.stringify({ skills: 5, tools: 0, output: 3 }));
		const { savings, cache } = saveStatsDeltas(path, { skills: 1, tools: 0, output: 0 }, EMPTY_EXTRACTION_TELEMETRY);
		assert.deepEqual(savings, { skills: 6, tools: 0, output: 3 });
		assert.equal(cache.output, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("usage pruning reloads under lock and persists deletions", () => {
	const dir = tempDir();
	try {
		const path = join(dir, "usage.json");
		saveUsageDelta(path, { old: { count: 1, lastUsed: 1 }, keep: { count: 2, lastUsed: 1 } });
		const pruned = pruneUsageFile(path, { now: 200 * 86_400_000, staleDays: 180, maxEntries: 10 });
		assert.deepEqual(pruned, { keep: { count: 2, lastUsed: 1 } });
		assert.deepEqual(loadUsageFile(path), pruned);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("temporary full output uses opaque SHA-256 content handles", () => {
	const dir = tempDir();
	try {
		const text = "first full output";
		const expected = `sko:${createHash("sha256").update(text).digest("base64url")}`;
		const first = saveTemporaryOutput(text, { directory: dir, now: 1_000 });
		const duplicate = saveTemporaryOutput(text, { directory: dir, now: 2_000 });
		const second = saveTemporaryOutput("second full output", { directory: dir, now: 2_000 });
		assert.equal(first, expected);
		assert.equal(duplicate, first);
		assert.ok(second);
		assert.notEqual(first, second);
		assert.match(first, /^sko:[A-Za-z0-9_-]{43}$/);
		assert.equal(first.includes(dir), false);
		assert.equal(resolveTemporaryOutput(first, { directory: dir, now: 2_500 }), text);
		assert.equal(resolveTemporaryOutput(second, { directory: dir, now: 2_500 }), "second full output");
		const files = readdirSync(dir).filter((name) => name.endsWith(".txt"));
		assert.equal(files.length, 2);
		if (process.platform !== "win32") {
			for (const file of files) assert.equal(statSync(join(dir, file)).mode & 0o777, 0o600);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("temporary output resolution validates handles and cleanup honors TTL", () => {
	const dir = tempDir();
	try {
		const stale = saveTemporaryOutput("stale", { directory: dir, now: 1_000, ttlMs: 5_000 });
		const fresh = saveTemporaryOutput("fresh", { directory: dir, now: 9_000, ttlMs: 5_000 });
		assert.ok(stale);
		assert.ok(fresh);
		const unrelated = join(dir, "keep.me");
		writeFileSync(unrelated, "unrelated", "utf8");
		assert.equal(resolveTemporaryOutput("sko:../../secret", { directory: dir }), undefined);
		assert.equal(cleanupTemporaryOutputs({ directory: dir, now: 10_000, ttlMs: 5_000 }), 1);
		assert.equal(resolveTemporaryOutput(stale, { directory: dir, now: 10_000, ttlMs: 5_000 }), undefined);
		assert.equal(resolveTemporaryOutput(fresh, { directory: dir, now: 10_000, ttlMs: 5_000 }), "fresh");
		assert.equal(existsSync(unrelated), true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a failed expiry deletion keeps the archive expired across later reads", (t) => {
	const directory = tempDir();
	try {
		const id = saveTemporaryOutput("expired output still on disk", { directory, now: 1_000, ttlMs: 100 });
		assert.ok(id);
		const digest = id.slice("sko:".length);
		const payload = join(directory, `${digest}.txt`);
		const metadata = join(directory, `${digest}.meta.json`);
		const originalUnlink = fs.unlinkSync;
		const blocked = t.mock.method(fs, "unlinkSync", (path: Parameters<typeof originalUnlink>[0]) => {
			if (path === payload) throw Object.assign(new Error("file temporarily locked"), { code: "EPERM" });
			return originalUnlink(path);
		});
		syncBuiltinESMExports();
		try {
			assert.equal(resolveTemporaryOutput(id, { directory, now: 1_101 }), undefined);
			assert.equal(resolveTemporaryOutput(id, { directory, now: 1_102 }), undefined);
			assert.equal(existsSync(payload), true);
			assert.equal(existsSync(metadata), true);
		} finally {
			blocked.mock.restore();
			syncBuiltinESMExports();
		}
		assert.equal(cleanupTemporaryOutputs({ directory, now: 1_103 }), 1);
		assert.deepEqual(readdirSync(directory), []);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("resolving an unknown archive handle leaves the storage root uncreated", () => {
	const root = tempDir();
	try {
		const directory = join(root, "outputs");
		assert.equal(resolveTemporaryOutput(`sko:${"a".repeat(43)}`, { directory }), undefined);
		assert.equal(existsSync(directory), false);
		assert.ok(saveTemporaryOutput("first output", { directory }));
		if (process.platform !== "win32") assert.equal(statSync(directory).mode & 0o777, 0o700);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("default archives follow the current temp root and lookup and cleanup create nothing", () => {
	const root = tempDir();
	try {
		const first = join(root, "first");
		const second = join(root, "second");
		for (const directory of [first, second]) fs.mkdirSync(directory, { mode: 0o700 });
		const id = withArchiveTempDirectory(first, () => saveTemporaryOutput("private default archive"));
		assert.ok(id);
		withArchiveTempDirectory(second, () => {
			assert.equal(resolveTemporaryOutput(id), undefined);
			assert.equal(cleanupTemporaryOutputs(), 0);
			assert.deepEqual(readdirSync(second), []);
		});
		withArchiveTempDirectory(first, () => {
			assert.equal(resolveTemporaryOutput(id), "private default archive");
			const namespace = join(first, archiveNamespace());
			assert.ok(existsSync(join(namespace, "outputs", `${id.slice(4)}.txt`)));
			if (process.geteuid) assert.equal(statSync(namespace).mode & 0o777, 0o700);
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("default archive operations reject symlinks and junctions in either managed directory", () => {
	const root = tempDir();
	try {
		const target = join(root, "target");
		const directory = join(target, "outputs");
		const id = saveTemporaryOutput("never touch this other archive", { directory, now: 1_000, ttlMs: 200 });
		assert.ok(id);
		for (const linkedComponent of ["namespace", "outputs"]) {
			const fixture = join(root, linkedComponent);
			const namespace = join(fixture, archiveNamespace());
			fs.mkdirSync(fixture, { mode: 0o700 });
			if (linkedComponent === "namespace") {
				fs.symlinkSync(target, namespace, "junction");
			} else {
				fs.mkdirSync(namespace, { mode: 0o700 });
				fs.symlinkSync(directory, join(namespace, "outputs"), "junction");
			}
			withArchiveTempDirectory(fixture, () => {
				assert.equal(resolveTemporaryOutput(id, { now: 1_050 }), undefined);
				assert.equal(cleanupTemporaryOutputs({ now: 2_000 }), 0);
				assert.equal(saveTemporaryOutput("must stay unarchived"), undefined);
			});
		}
		assert.equal(resolveTemporaryOutput(id, { directory, now: 1_050 }), "never touch this other archive");
		assert.equal(readdirSync(directory).length, 2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("POSIX default archives retain private legacy receipts and ignore foreign or shared roots", { skip: !process.geteuid }, (t) => {
	const root = tempDir();
	const alias = join(root, "temp-alias");
	const legacy = join(alias, "pi-skill-optimizer");
	const directory = join(legacy, "outputs");
	try {
		const storage = join(root, "storage");
		fs.mkdirSync(storage, { mode: 0o700 });
		fs.symlinkSync(storage, alias, "dir");
		const id = saveTemporaryOutput("existing legacy receipt", { directory, now: 1_000, ttlMs: 500 });
		assert.ok(id);
		withArchiveTempDirectory(alias, () => {
			assert.equal(resolveTemporaryOutput(id, { now: 1_100 }), "existing legacy receipt");
			assert.equal(saveTemporaryOutput("existing legacy receipt", { now: 1_200, ttlMs: 1_000 }), id);
			assert.equal(resolveTemporaryOutput(id, { now: 1_800 }), "existing legacy receipt");
			fs.chmodSync(legacy, 0o777);
			assert.equal(resolveTemporaryOutput(id, { now: 1_800 }), undefined);
			assert.equal(cleanupTemporaryOutputs({ now: 3_000 }), 0);
			fs.chmodSync(legacy, 0o700);
			const local = saveTemporaryOutput("separate current archive", { now: 1_900, ttlMs: 5_000 });
			assert.ok(local);
			const canonicalLegacy = fs.realpathSync(legacy);
			let foreignOwnerChecked = false;
			const originalLstat = fs.lstatSync;
			const foreign = t.mock.method(fs, "lstatSync", (path: Parameters<typeof originalLstat>[0]) => {
				const info = originalLstat(path);
				if (path === canonicalLegacy) {
					info.uid = process.geteuid!() + 1;
					foreignOwnerChecked = true;
				}
				return info;
			});
			syncBuiltinESMExports();
			try {
				const resolved = resolveTemporaryOutput(id, { now: 1_800 });
				assert.ok(foreignOwnerChecked, "lookup must check the canonical legacy directory's ownership");
				assert.equal(resolved, undefined);
				assert.equal(cleanupTemporaryOutputs({ now: 3_000 }), 0);
				assert.equal(resolveTemporaryOutput(local, { now: 3_000 }), "separate current archive");
			} finally {
				foreign.mock.restore();
				syncBuiltinESMExports();
			}
			assert.equal(cleanupTemporaryOutputs({ now: 3_000 }), 1);
			assert.deepEqual(readdirSync(directory), []);
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("default archive lease is seven days and does not depend on the reader TTL", () => {
	const dir = tempDir();
	try {
		const savedAt = 1_000;
		const sevenDays = 7 * 24 * 60 * 60 * 1_000;
		assert.equal(DEFAULT_OUTPUT_ARCHIVE_TTL_MS, sevenDays);
		const id = saveTemporaryOutput("default lifetime", { directory: dir, now: savedAt });
		assert.ok(id);
		assert.equal(resolveTemporaryOutput(id, { directory: dir, now: savedAt + 6 * 24 * 60 * 60 * 1_000, ttlMs: 1 }), "default lifetime");
		assert.equal(resolveTemporaryOutput(id, { directory: dir, now: savedAt + 8 * 24 * 60 * 60 * 1_000, ttlMs: 30 * 24 * 60 * 60 * 1_000 }), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("archive cleanup uses each archive lease instead of the current project's TTL", () => {
	const dir = tempDir();
	try {
		const longTtl = 7 * 24 * 60 * 60 * 1_000;
		const id = saveTemporaryOutput("long-lived output", { directory: dir, now: 1_000, ttlMs: longTtl });
		assert.ok(id);
		assert.equal(cleanupTemporaryOutputs({ directory: dir, now: 2 * 60 * 60 * 1_000, ttlMs: 60 * 60 * 1_000 }), 0);
		assert.equal(resolveTemporaryOutput(id, { directory: dir, now: 2 * 60 * 60 * 1_000, ttlMs: 60 * 60 * 1_000 }), "long-lived output");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("cleanup takes what a killed process stranded and never locks a fresh archive", (t) => {
	const dir = tempDir();
	try {
		const now = 10 * DEFAULT_OUTPUT_ARCHIVE_TTL_MS, pid = deadPid();
		const fresh = saveTemporaryOutput("still leased", { directory: dir, now });
		assert.ok(fresh);
		const orphan = (letter: string) => join(dir, `${letter.repeat(43)}.meta.json`);
		writeFileSync(orphan("A"), JSON.stringify({ version: 1, expiresAt: now - 1 }));
		writeFileSync(orphan("B"), JSON.stringify({ version: 1, expiresAt: now + 60_000 })); // its payload may be about to land
		writeFileSync(orphan("C"), "{");
		writeFileSync(`${orphan("D")}.lock`, `${pid}:1:abc123:${lockHost(dir)}`);
		const stranded = [`.${pid}-${"a".repeat(24)}.tmp`, `.${pid}-1797894529858-7bjuyb3k809.tmp`, `${"E".repeat(43)}.meta.json.lock.${pid}-${"b".repeat(24)}.tmp`];
		const recent = `.${pid}-${"f".repeat(24)}.tmp`; // its writer may be alive in another container
		const kept = [`.${process.pid}-${"c".repeat(24)}.tmp`, "notes.tmp", `.${pid}-notes.tmp`, `notes.txt.lock.${pid}-${"b".repeat(24)}.tmp`];
		const old = new Date(Date.now() - 2 * 60 * 60_000);
		for (const name of [...stranded, ...kept, recent]) {
			writeFileSync(join(dir, name), "content");
			if (name !== recent) utimesSync(join(dir, name), old, old);
		}
		kept.push(recent);
		const locks: string[] = [];
		const link = fs.linkSync;
		const spy = t.mock.method(fs, "linkSync", (from: Parameters<typeof link>[0], to: Parameters<typeof link>[1]) => { locks.push(String(to)); return link(from, to); });
		syncBuiltinESMExports();
		try { assert.equal(cleanupTemporaryOutputs({ directory: dir, now }), 0); }
		finally { spy.mock.restore(); syncBuiltinESMExports(); }
		assert.ok(locks.every((path) => !path.includes(fresh.slice(4)) && !path.includes("B".repeat(43))), "a fresh lease is read without a lock");
		const digest = fresh.slice(4);
		assert.deepEqual(readdirSync(dir).sort(), [`${digest}.txt`, `${digest}.meta.json`, `${"B".repeat(43)}.meta.json`, `${"C".repeat(43)}.meta.json`, ...kept].sort());
		assert.equal(resolveTemporaryOutput(fresh, { directory: dir, now }), "still leased");
		writeFileSync(join(dir, stranded[1]!), "content");
		utimesSync(join(dir, stranded[1]!), old, old);
		removeAbandonedTemporaries(dir);
		removeAbandonedTemporaries(join(dir, "missing"));
		assert.equal(existsSync(join(dir, stranded[1]!)), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("cleanup keeps an archive renewed while it waited for the lock", (t) => {
	const dir = tempDir();
	try {
		const id = saveTemporaryOutput("renewed output", { directory: dir, now: 1_000, ttlMs: 1_000 });
		assert.ok(id);
		const lease = join(dir, `${id.slice(4)}.meta.json`);
		const link = fs.linkSync;
		const spy = t.mock.method(fs, "linkSync", (from: Parameters<typeof link>[0], to: Parameters<typeof link>[1]) => {
			writeFileSync(lease, JSON.stringify({ version: 1, expiresAt: 60_000 }));
			return link(from, to);
		});
		syncBuiltinESMExports();
		try { assert.equal(cleanupTemporaryOutputs({ directory: dir, now: 5_000 }), 0); }
		finally { spy.mock.restore(); syncBuiltinESMExports(); }
		assert.equal(resolveTemporaryOutput(id, { directory: dir, now: 5_000 }), "renewed output");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("re-saving the same archive extends but never shortens its expiry", () => {
	const dir = tempDir();
	try {
		const first = saveTemporaryOutput("shared output", { directory: dir, now: 1_000, ttlMs: 10_000 });
		assert.ok(first);
		const shorter = saveTemporaryOutput("shared output", { directory: dir, now: 2_000, ttlMs: 1_000 });
		assert.equal(shorter, first);
		assert.equal(resolveTemporaryOutput(first, { directory: dir, now: 5_000, ttlMs: 1_000 }), "shared output");

		const extended = saveTemporaryOutput("shared output", { directory: dir, now: 6_000, ttlMs: 20_000 });
		assert.equal(extended, first);
		assert.equal(resolveTemporaryOutput(first, { directory: dir, now: 25_000, ttlMs: 1_000 }), "shared output");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("archives fail open for lone UTF-16 surrogates while preserving valid emoji", () => {
	const dir = tempDir();
	try {
		for (const malformed of ["\uD800", "\uDC00", "before\uD800after", "before\uDC00after"]) {
			assert.equal(saveTemporaryOutput(malformed, { directory: dir }), undefined);
		}
		const valid = "before🙂after";
		const id = saveTemporaryOutput(valid, { directory: dir });
		assert.ok(id);
		assert.equal(resolveTemporaryOutput(id, { directory: dir }), valid);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("legacy archives use a fixed seven-day fallback independent of the reader TTL", () => {
	const dir = tempDir();
	try {
		const savedAt = 1_000;
		const id = saveTemporaryOutput("legacy output", { directory: dir, now: savedAt });
		assert.ok(id);
		const digest = id.slice("sko:".length);
		unlinkSync(join(dir, `${digest}.meta.json`));

		assert.equal(resolveTemporaryOutput(id, { directory: dir, now: savedAt + 6 * 24 * 60 * 60 * 1_000, ttlMs: 1 }), "legacy output");
		assert.equal(resolveTemporaryOutput(id, { directory: dir, now: savedAt + 8 * 24 * 60 * 60 * 1_000, ttlMs: 30 * 24 * 60 * 60 * 1_000 }), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("corrupt archive expiry metadata fails closed without deleting the archive", () => {
	const dir = tempDir();
	try {
		const id = saveTemporaryOutput("archive with bad metadata", { directory: dir, now: 1_000 });
		assert.ok(id);
		const digest = id.slice("sko:".length);
		const metadata = join(dir, `${digest}.meta.json`);
		writeFileSync(metadata, "{broken", "utf8");

		assert.equal(resolveTemporaryOutput(id, { directory: dir, now: 2_000 }), undefined);
		assert.equal(cleanupTemporaryOutputs({ directory: dir, now: 10_000_000_000 }), 0);
		assert.equal(existsSync(join(dir, `${digest}.txt`)), true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("invalid UTF-8 cannot turn an archive into replacement text or authorize cleanup", () => {
	const directory = tempDir();
	try {
		const bytes = Buffer.from([0xff]);
		const digest = createHash("sha256").update(bytes).digest("base64url");
		writeFileSync(join(directory, `${digest}.txt`), bytes);
		assert.equal(resolveTemporaryOutput(`sko:${digest}`, { directory }), undefined);
		const id = saveTemporaryOutput("valid payload", { directory, now: 1_000 });
		assert.ok(id);
		const stem = join(directory, id.slice(4));
		writeFileSync(`${stem}.meta.json`, Buffer.concat([
			Buffer.from('{"version":1,"expiresAt":1000,"extra":"'), bytes, Buffer.from('"}'),
		]));
		assert.equal(cleanupTemporaryOutputs({ directory, now: 2_000 }), 0);
		assert.equal(readFileSync(`${stem}.txt`, "utf8"), "valid payload");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("malformed orphan expiry metadata cannot leave new unleased output on disk", () => {
	const directory = tempDir();
	try {
		const text = "output with an orphaned sidecar";
		const digest = createHash("sha256").update(text).digest("base64url");
		const metadata = join(directory, `${digest}.meta.json`);
		writeFileSync(metadata, "{broken", "utf8");
		assert.equal(saveTemporaryOutput(text, { directory }), undefined);
		assert.deepEqual(readdirSync(directory), [`${digest}.meta.json`]);
		assert.equal(readFileSync(metadata, "utf8"), "{broken");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("failure to commit a new archive lease cannot publish a readable legacy payload", (t) => {
	const directory = tempDir();
	try {
		const text = "output without committed lease";
		const digest = createHash("sha256").update(text).digest("base64url");
		const metadata = join(directory, `${digest}.meta.json`);
		const originalRename = fs.renameSync;
		const blocked = t.mock.method(fs, "renameSync", (from: Parameters<typeof originalRename>[0], to: Parameters<typeof originalRename>[1]) => {
			if (to === metadata) throw Object.assign(new Error("lease replacement failed"), { code: "EPERM" });
			return originalRename(from, to);
		});
		syncBuiltinESMExports();
		try {
			assert.equal(saveTemporaryOutput(text, { directory, now: 1_000, ttlMs: 100 }), undefined);
			assert.equal(resolveTemporaryOutput(`sko:${digest}`, { directory, now: 1_101 }), undefined);
			assert.deepEqual(readdirSync(directory), []);
		} finally {
			blocked.mock.restore();
			syncBuiltinESMExports();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a corrupt persisted snapshot is preserved rather than overwritten", () => {
	const dir = tempDir();
	try {
		const path = join(dir, "usage.json");
		writeFileSync(path, "{broken", "utf8");
		assert.throws(() => saveUsageDelta(path, { alpha: { count: 1, lastUsed: 100 } }));
		assert.equal(readFileSync(path, "utf8"), "{broken");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
