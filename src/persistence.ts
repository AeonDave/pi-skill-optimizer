/**
 * Synchronous persistence primitives for the extension runtime.
 *
 * Writes are atomic per file and serialized with an ownership-token lock.
 * Profile writes additionally use optimistic revisions so an init computed from
 * a stale snapshot cannot replace a newer profile. Usage and telemetry writes
 * merge process-local deltas into the latest snapshot while holding the lock.
 */

import { isUtf8 } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	linkSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	lstatSync,
	readlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { EMPTY_PROFILE, mergeProfiles, normalizeProfile, type SkillOptimizerProfile } from "./profile.ts";
import { addExtractionTelemetry, addProviderCacheTelemetry, addSavings, EMPTY_EXTRACTION_TELEMETRY, EMPTY_PROVIDER_CACHE_TELEMETRY, EMPTY_SAVINGS, normalizeExtractionTelemetry, normalizeProviderCacheTelemetry, normalizeStatsFile, toStatsFile, type ExtractionTelemetry, type ProviderCacheTelemetry, type SavingsByArea } from "./stats.ts";
import { mergeUsageStats, normalizeUsageFile, pruneUsageStats, toUsageFile, type SkillUsageStats, type UsagePruneOptions } from "./usage.ts";

const LOCK_WAIT_MS = 250;
const LEFTOVER_MS = 60 * 60 * 1_000;
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));

const OUTPUT_ARCHIVE_ID_PREFIX = "sko:";
const OUTPUT_ARCHIVE_DIGEST_RE = /^[A-Za-z0-9_-]{43}$/;
const OUTPUT_ARCHIVE_NAME_RE = /^([A-Za-z0-9_-]{43})\.(?:txt|meta\.json(?:\.lock)?)$/;
const OUTPUT_ARCHIVE_NAMESPACE = "pi-skill-optimizer";
const LEGACY_OUTPUT_ARCHIVE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const OUTPUT_ARCHIVE_METADATA_VERSION = 1;
export const DEFAULT_OUTPUT_ARCHIVE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

export interface TemporaryOutputArchiveOptions {
	/** Internal storage root. IDs never contain this path. */
	directory?: string;
	/** Clock override for deterministic cleanup and tests. */
	now?: number;
	/** Requested lifetime when saving; each archive stores its own expiry. Defaults to seven days. */
	ttlMs?: number;
}

export interface StoredProfile {
	exists: boolean;
	profile: SkillOptimizerProfile;
	hashes: Record<string, string>;
	initVersion: number;
	revision: string | null;
}

export interface ProfileWrite {
	path: string;
	profile: SkillOptimizerProfile;
	skillCount: number;
	hashes: Record<string, string>;
	expectedRevision: string | null;
}

export class ConcurrentFileUpdateError extends Error {
	constructor(path: string) {
		super(`file changed while preparing update: ${path}`);
		this.name = "ConcurrentFileUpdateError";
	}
}

export function fileExists(path: string): boolean {
	return existsSync(path);
}

function revision(content: string | Buffer): string {
	return createHash("sha256").update(content).digest("hex");
}

function readBytes(path: string): Buffer | undefined {
	try {
		return readFileSync(path);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
}

function readText(path: string): { text: string; revision: string } | undefined {
	const bytes = readBytes(path);
	return bytes && { text: bytes.toString("utf8"), revision: revision(bytes) };
}

function readJson(path: string): unknown | undefined {
	const stored = readText(path);
	return stored ? JSON.parse(stored.text) : undefined;
}

/** Replace JSON atomically and return its exact written revision. Callers coordinate writers. */
export function writeJsonAtomic(path: string, value: unknown): string {
	return replaceAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

function replaceAtomic(path: string, text: string | Buffer): string {
	mkdirSync(dirname(path), { recursive: true });
	const temp = join(dirname(path), `.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
	let fd: number | undefined;
	try {
		fd = openSync(temp, "wx", 0o600);
		writeFileSync(fd, text, "utf8");
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(temp, path);
		return revision(text);
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* best effort */ }
		}
		try { unlinkSync(temp); } catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") { /* best effort */ }
		}
	}
}

/** Windows refuses access to a file while another process is still deleting it. */
function isBusy(error: unknown): boolean {
	return process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "");
}

function publishCompleteLock(lockPath: string, token: string): boolean {
	let tempPath = "";
	let fd: number | undefined;
	while (fd === undefined) {
		tempPath = `${lockPath}.${process.pid}-${randomBytes(12).toString("hex")}.tmp`;
		try {
			fd = openSync(tempPath, "wx", 0o600);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	try {
		writeFileSync(fd, token, "utf8");
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		try {
			// Hard-link publication is exclusive and atomic: readers see either no lock
			// or the complete, synced owner record, never an empty lock file.
			linkSync(tempPath, lockPath);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST" || isBusy(error)) return false;
			throw error;
		}
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* best effort */ }
		}
		try { unlinkSync(tempPath); } catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") { /* best effort */ }
		}
	}
}

/** Where a PID has meaning. Containers can share a directory and a host name, but not their processes. */
function processHost(): string {
	try {
		return process.platform === "linux" ? `${hostname()} ${readlinkSync("/proc/self/ns/pid")}` : hostname();
	} catch {
		return hostname();
	}
}

function isLeftover(path: string): boolean {
	const info = lstatSync(path, { throwIfNoEntry: false });
	return info !== undefined && Date.now() - info.mtimeMs > LEFTOVER_MS;
}

/** Only ESRCH proves that a process has exited. */
function isDead(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

/** Locks from before 3.4 carry no host, so they must also be old. Any other content stays for manual recovery. */
function isAbandonedLock(lockPath: string): boolean {
	const owner = /^([1-9]\d*):\d+:[a-f0-9]+(?::(.+))?$/.exec(readBytes(lockPath)?.toString("utf8") ?? "");
	if (!owner || !isDead(Number(owner[1]))) return false;
	return owner[2] === undefined ? isLeftover(lockPath) : owner[2] === processHost();
}

/**
 * Remove the lock of a killed process. Every contender publishes a unique marker before looking
 * for others, so two can never proceed together, and the lock is read again under that claim:
 * a successor's lock is never removed. A file in use is contention: the caller waits and retries.
 */
function recoverAbandonedLock(lockPath: string): boolean {
	try {
		return isAbandonedLock(lockPath) && removeAbandonedLock(lockPath);
	} catch (error) {
		if (isBusy(error)) return false;
		throw error;
	}
}

function removeAbandonedLock(lockPath: string): boolean {
	const directory = dirname(lockPath);
	const prefix = `${basename(lockPath)}.claim-`;
	const marker = `${prefix}${process.pid}-${randomBytes(12).toString("hex")}`;
	writeFileSync(join(directory, marker), "", { flag: "wx", mode: 0o600 });
	try {
		for (const name of readdirSync(directory)) {
			if (name === marker || !name.startsWith(prefix)) continue;
			const pid = /^(\d+)-[a-f0-9]{24}$/.exec(name.slice(prefix.length))?.[1];
			// A claimant in another container looks dead from here. Only an old claim is certainly abandoned.
			if (!pid || !isDead(Number(pid)) || !isLeftover(join(directory, name))) return false;
			try { unlinkSync(join(directory, name)); } catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		if (!isAbandonedLock(lockPath)) return false;
		unlinkSync(lockPath);
		return true;
	} finally {
		try { unlinkSync(join(directory, marker)); } catch { /* removed with this process's other leftovers */ }
	}
}

/** Exactly the names replaceAtomic, writeOutputArchive, publishCompleteLock and removeAbandonedLock give their files. */
const TEMPORARY_FILE_RE = /^\.(\d+)-(?:\d{13}-[a-z0-9]+|[a-f0-9]{24})\.tmp$/;
const LOCK_LEFTOVER_RE = /^(?:(?:stats|usage|profile)\.json|[A-Za-z0-9_-]{43}\.meta\.json)\.lock\.(?:(\d+)-[a-f0-9]{24}\.tmp|claim-(\d+)-[a-f0-9]{24})$/;

/** Their names are never reused and they live for milliseconds. The hour covers a PID this process cannot see. */
export function removeAbandonedTemporaries(directory: string): void {
	let names: string[];
	try { names = readdirSync(directory); } catch { return; }
	for (const name of names) {
		const match = TEMPORARY_FILE_RE.exec(name) ?? LOCK_LEFTOVER_RE.exec(name);
		if (!match || !isDead(Number(match[1] ?? match[2]))) continue;
		const path = join(directory, name);
		try { if (isLeftover(path)) unlinkSync(path); } catch { /* another process removed it */ }
	}
}

function acquireLock(path: string): { lockPath: string; token: string } {
	mkdirSync(dirname(path), { recursive: true });
	const lockPath = `${path}.lock`;
	const deadline = performance.now() + LOCK_WAIT_MS;
	while (true) {
		const token = `${process.pid}:${Date.now()}:${randomBytes(12).toString("hex")}:${processHost()}`;
		if (publishCompleteLock(lockPath, token)) return { lockPath, token };
		if (recoverAbandonedLock(lockPath)) continue;
		if (performance.now() >= deadline) {
			throw new Error(
				`timed out waiting for file lock: ${lockPath}. If this persists, confirm no optimizer process is using it, then remove the lock file and retry.`,
			);
		}
		Atomics.wait(LOCK_SLEEP, 0, 0, 5 + Math.random() * 10);
	}
}

function releaseLock(lock: { lockPath: string; token: string }): void {
	try {
		if (readFileSync(lock.lockPath, "utf8") === lock.token) unlinkSync(lock.lockPath);
	} catch {
		// Release is best effort; never remove an externally changed lock.
	}
}

/** Acquire multiple locks in stable order to avoid cross-process deadlocks. */
export function withFileLocks<T>(paths: readonly string[], action: () => T): T {
	const locks: Array<{ lockPath: string; token: string }> = [];
	try {
		for (const path of [...new Set(paths)].sort()) locks.push(acquireLock(path));
		return action();
	} finally {
		for (let i = locks.length - 1; i >= 0; i--) releaseLock(locks[i]);
	}
}

function sanitizeHashes(value: unknown): Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const out: Record<string, string> = {};
	for (const [name, hash] of Object.entries(value as Record<string, unknown>)) {
		if (typeof hash === "string" && hash) {
			Object.defineProperty(out, name, { value: hash, enumerable: true, configurable: true, writable: true });
		}
	}
	return out;
}

export function readStoredProfile(path: string): StoredProfile {
	const stored = readText(path);
	if (!stored) return { exists: false, profile: EMPTY_PROFILE, hashes: {}, initVersion: 0, revision: null };
	const parsed = JSON.parse(stored.text) as unknown;
	const raw = parsed && typeof parsed === "object" && !Array.isArray(parsed)
		? parsed as { skillHashes?: unknown; initVersion?: unknown }
		: {};
	return {
		exists: true,
		profile: normalizeProfile(parsed),
		hashes: sanitizeHashes(raw.skillHashes),
		initVersion: typeof raw.initVersion === "number" ? raw.initVersion : 0,
		revision: stored.revision,
	};
}

export function loadMergedProfile(paths: { global: string; project: string }): SkillOptimizerProfile {
	const globalProfile = readStoredProfile(paths.global).profile;
	if (paths.project === paths.global) return globalProfile;
	return mergeProfiles(globalProfile, readStoredProfile(paths.project).profile);
}

/** Commit profiles and return their own revisions, never a later writer's snapshot. */
export function writeProfileFiles(writes: readonly ProfileWrite[], initVersion: number, now = Date.now()): ReadonlyMap<string, string> {
	if (writes.length === 0) return new Map();
	const paths = writes.map((write) => write.path);
	if (new Set(paths).size !== paths.length) throw new Error("duplicate path in profile write set");
	return withFileLocks(paths, () => {
		const originals = new Map<string, Buffer>();
		for (const write of writes) {
			const bytes = readBytes(write.path);
			if ((bytes ? revision(bytes) : null) !== write.expectedRevision) throw new ConcurrentFileUpdateError(write.path);
			if (bytes) originals.set(write.path, bytes);
		}
		const generatedAt = new Date(now).toISOString();
		const revisions = new Map<string, string>();
		try {
			for (const write of writes) {
				revisions.set(write.path, writeJsonAtomic(write.path, {
					version: 2, initVersion, generatedAt, skillCount: write.skillCount,
					...write.profile, skillHashes: write.hashes,
				}));
			}
			return revisions;
		} catch (error) {
			// Undo a partial scope move while both locks are held. Not crash-atomic.
			for (const [path, committed] of revisions) {
				try {
					if (readText(path)?.revision !== committed) throw new ConcurrentFileUpdateError(path);
					const original = originals.get(path);
					if (original) replaceAtomic(path, original);
					else unlinkSync(path);
				} catch (rollback) {
					throw new AggregateError([error, rollback], `Profile rollback failed; inspect ${path}: ${String(rollback)}`);
				}
			}
			throw error;
		}
	});
}

export function loadUsageFile(path: string): SkillUsageStats {
	const parsed = readJson(path);
	return parsed === undefined ? {} : normalizeUsageFile(parsed);
}

export function saveUsageDelta(path: string, delta: SkillUsageStats, pruneOptions?: UsagePruneOptions): SkillUsageStats {
	return withFileLocks([path], () => {
		const merged = mergeUsageStats(loadUsageFile(path), delta);
		// A new skill starts with one use. Keep it, or a full history could never learn it.
		const next = pruneOptions
			? pruneUsageStats(merged, { ...pruneOptions, protectedNames: [...pruneOptions.protectedNames ?? [], ...Object.keys(delta)] })
			: merged;
		writeJsonAtomic(path, toUsageFile(next));
		return next;
	});
}

/** Only forget explicitly retired entries that have not changed since the user was asked. */
export function forgetRetiredUsage(path: string, expected: SkillUsageStats): number {
	if (Object.keys(expected).length === 0) return 0;
	return withFileLocks([path], () => {
		const file = readJson(path) as { version?: unknown; skills?: SkillUsageStats } | undefined;
		if (file === undefined) return 0;
		if (file?.version !== 1 || !file.skills || typeof file.skills !== "object" || Array.isArray(file.skills)) {
			throw new Error("Unrecognized usage format; history retained");
		}
		let count = 0;
		for (const [name, before] of Object.entries(expected)) {
			const current = Object.hasOwn(file.skills, name) ? file.skills[name] : undefined;
			if (current?.count !== before.count || current.lastUsed !== before.lastUsed) continue;
			delete file.skills[name];
			count++;
		}
		if (count) writeJsonAtomic(path, { ...file, updatedAt: new Date().toISOString() });
		return count;
	});
}

export function pruneUsageFile(path: string, options: UsagePruneOptions): SkillUsageStats {
	return withFileLocks([path], () => {
		const current = loadUsageFile(path);
		const pruned = pruneUsageStats(current, options);
		if (pruned !== current) writeJsonAtomic(path, toUsageFile(pruned));
		return pruned;
	});
}

export interface SavedStats {
	savings: SavingsByArea;
	extraction: ExtractionTelemetry;
	cache: ProviderCacheTelemetry;
}

/** Load all v1-v3 statistics with a single read, suitable for runtime snapshots. */
export function loadStatsSnapshot(path: string): SavedStats {
	const parsed = readJson(path);
	if (parsed === undefined) {
		return {
			savings: { ...EMPTY_SAVINGS },
			extraction: { ...EMPTY_EXTRACTION_TELEMETRY },
			cache: { ...EMPTY_PROVIDER_CACHE_TELEMETRY },
		};
	}
	return {
		savings: normalizeStatsFile(parsed),
		extraction: normalizeExtractionTelemetry(parsed),
		cache: normalizeProviderCacheTelemetry(parsed),
	};
}

export function saveStatsDeltas(
	path: string,
	savingsDelta: SavingsByArea,
	extractionDelta: ExtractionTelemetry,
	cacheDelta: ProviderCacheTelemetry = EMPTY_PROVIDER_CACHE_TELEMETRY,
): SavedStats {
	return withFileLocks([path], () => {
		const parsed = readJson(path);
		const savings = addSavings(parsed === undefined ? { ...EMPTY_SAVINGS } : normalizeStatsFile(parsed), savingsDelta);
		const extraction = addExtractionTelemetry(
			parsed === undefined ? { ...EMPTY_EXTRACTION_TELEMETRY } : normalizeExtractionTelemetry(parsed),
			extractionDelta,
		);
		const cache = addProviderCacheTelemetry(
			parsed === undefined ? { ...EMPTY_PROVIDER_CACHE_TELEMETRY } : normalizeProviderCacheTelemetry(parsed),
			cacheDelta,
		);
		writeJsonAtomic(path, toStatsFile(savings, Date.now(), extraction, cache));
		return { savings, extraction, cache };
	});
}

/** Use the current temp location and verify the POSIX parents that can replace it. */
function verifiedTemporaryRoot(uid: number | undefined): string | undefined {
	try {
		const root = realpathSync(tmpdir());
		if (uid === undefined) return root;
		let path = root;
		for (;;) {
			const info = lstatSync(path);
			if (!info.isDirectory() || (info.uid !== uid && info.uid !== 0)
				|| ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)) return undefined;
			const parent = dirname(path);
			if (parent === path) return root;
			path = parent;
		}
	} catch {
		return undefined;
	}
}

/** Validate each managed component, including preexisting directories and junctions. */
function verifiedArchiveDirectory(root: string, namespace: string, uid: number | undefined, create: boolean): string | undefined {
	const parent = join(root, namespace);
	const directory = join(parent, "outputs");
	for (const path of [parent, directory]) {
		try {
			if (create) {
				try { mkdirSync(path, { mode: 0o700 }); }
				catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined; }
			}
			const info = lstatSync(path);
			if (!info.isDirectory() || (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0))) return undefined;
		} catch {
			return undefined;
		}
	}
	return directory;
}

function archiveDirectories(options: TemporaryOutputArchiveOptions, create = false): string[] {
	if (options.directory !== undefined) return [options.directory];
	const uid = process.geteuid?.();
	const root = verifiedTemporaryRoot(uid);
	if (!root) return [];
	const namespace = uid === undefined ? OUTPUT_ARCHIVE_NAMESPACE : `${OUTPUT_ARCHIVE_NAMESPACE}-${uid}`;
	const primary = verifiedArchiveDirectory(root, namespace, uid, create);
	const legacy = uid === undefined ? undefined : verifiedArchiveDirectory(root, OUTPUT_ARCHIVE_NAMESPACE, uid, false);
	return [primary, legacy].filter((path): path is string => path !== undefined);
}

function archiveNow(options: TemporaryOutputArchiveOptions): number {
	return typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
}

function archiveTtl(options: TemporaryOutputArchiveOptions): number {
	return typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
		? options.ttlMs
		: DEFAULT_OUTPUT_ARCHIVE_TTL_MS;
}

function outputDigest(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("base64url");
}

function digestFromArchiveId(id: string): string | undefined {
	if (!id.startsWith(OUTPUT_ARCHIVE_ID_PREFIX)) return undefined;
	const digest = id.slice(OUTPUT_ARCHIVE_ID_PREFIX.length);
	return OUTPUT_ARCHIVE_DIGEST_RE.test(digest) ? digest : undefined;
}

function outputArchivePath(directory: string, digest: string): string {
	return join(directory, `${digest}.txt`);
}

function outputArchiveMetadataPath(directory: string, digest: string): string {
	return join(directory, `${digest}.meta.json`);
}

interface ArchiveExpiry {
	valid: boolean;
	expiresAt: number;
}

/** A missing sidecar is a legacy archive and receives a fixed seven-day lease. */
function readArchiveExpiry(metadataPath: string, legacyMtimeMs?: number): ArchiveExpiry {
	let info: ReturnType<typeof lstatSync>;
	try {
		info = lstatSync(metadataPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return {
				valid: true,
				expiresAt: legacyMtimeMs === undefined ? Number.NEGATIVE_INFINITY : legacyMtimeMs + LEGACY_OUTPUT_ARCHIVE_TTL_MS,
			};
		}
		return { valid: false, expiresAt: 0 };
	}
	if (!info.isFile() || info.isSymbolicLink()) return { valid: false, expiresAt: 0 };
	let parsed: unknown;
	try {
		const bytes = readFileSync(metadataPath);
		if (!isUtf8(bytes)) return { valid: false, expiresAt: 0 };
		parsed = JSON.parse(bytes.toString("utf8")) as unknown;
	}
	catch { return { valid: false, expiresAt: 0 }; }
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { valid: false, expiresAt: 0 };
	const metadata = parsed as { version?: unknown; expiresAt?: unknown };
	if (metadata.version !== OUTPUT_ARCHIVE_METADATA_VERSION
		|| typeof metadata.expiresAt !== "number"
		|| !Number.isFinite(metadata.expiresAt)) return { valid: false, expiresAt: 0 };
	return { valid: true, expiresAt: metadata.expiresAt };
}

function writeOutputArchive(path: string, directory: string, text: string, digest: string, now: number): boolean {
	const temp = join(directory, `.${process.pid}-${randomBytes(12).toString("hex")}.tmp`);
	let fd: number | undefined;
	try {
		fd = openSync(temp, "wx", 0o600);
		writeFileSync(fd, text, "utf8");
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(temp, path);
		const timestamp = new Date(now);
		utimesSync(path, timestamp, timestamp);
		const info = lstatSync(path);
		return info.isFile() && !info.isSymbolicLink() && outputDigest(readFileSync(path)) === digest;
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* best effort */ }
		}
		try { unlinkSync(temp); } catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") { /* best effort */ }
		}
	}
}

/**
 * Archive a full tool output and return a provider-safe content-addressed handle.
 * The handle contains only a SHA-256 digest, never a local path. Saving identical
 * content returns the same handle and refreshes its TTL.
 */
export function saveTemporaryOutput(text: string, options: TemporaryOutputArchiveOptions = {}): string | undefined {
	if (!text.isWellFormed()) return undefined;
	const now = archiveNow(options);
	const digest = outputDigest(text);
	const directories = archiveDirectories(options, true);
	// Refresh an existing legacy receipt in place so its saved expiry never shrinks.
	const directory = directories.find((candidate) => existsSync(outputArchivePath(candidate, digest))) ?? directories[0];
	if (!directory) return undefined;
	const id = `${OUTPUT_ARCHIVE_ID_PREFIX}${digest}`;
	const path = outputArchivePath(directory, digest);
	const metadataPath = outputArchiveMetadataPath(directory, digest);
	try {
		if (options.directory !== undefined) mkdirSync(directory, { recursive: true, mode: 0o700 });
		return withFileLocks([metadataPath], () => {
			let existingMtimeMs: number | undefined;
			try {
				const info = lstatSync(path);
				if (!info.isFile() || info.isSymbolicLink() || outputDigest(readFileSync(path)) !== digest) return undefined;
				existingMtimeMs = info.mtimeMs;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
			}

			const previous = readArchiveExpiry(metadataPath, existingMtimeMs);
			if (!previous.valid) return undefined;
			const expiresAt = Math.max(previous.expiresAt, now + archiveTtl(options));
			// A payload published without its lease would be recoverable with the legacy TTL.
			writeJsonAtomic(metadataPath, { version: OUTPUT_ARCHIVE_METADATA_VERSION, expiresAt });
			if (existingMtimeMs === undefined && !writeOutputArchive(path, directory, text, digest, now)) return undefined;
			return id;
		});
	} catch {
		return undefined;
	}
}

/** Resolve an opaque archive handle using its stored expiry and verified content digest. */
export function resolveTemporaryOutput(id: string, options: TemporaryOutputArchiveOptions = {}): string | undefined {
	const digest = digestFromArchiveId(id);
	if (!digest) return undefined;
	const now = archiveNow(options);
	for (const directory of archiveDirectories(options)) {
		const text = resolveArchivedOutput(directory, digest, now);
		if (text !== undefined) return text;
	}
	return undefined;
}

function resolveArchivedOutput(directory: string, digest: string, now: number): string | undefined {
	const path = outputArchivePath(directory, digest);
	const metadataPath = outputArchiveMetadataPath(directory, digest);
	if (!existsSync(path)) return undefined; // A lookup must not create the archive directory through the lock.
	try {
		return withFileLocks([metadataPath], () => {
			const info = lstatSync(path);
			if (!info.isFile() || info.isSymbolicLink()) return undefined;
			const expiry = readArchiveExpiry(metadataPath, info.mtimeMs);
			if (!expiry.valid) return undefined;
			if (now > expiry.expiresAt) {
				// Keep the expiry in force when a locked payload cannot be removed yet.
				unlinkSync(path);
				try { unlinkSync(metadataPath); } catch { /* best effort */ }
				return undefined;
			}
			const stored = readFileSync(path);
			if (outputDigest(stored) !== digest || !isUtf8(stored)) return undefined;
			return stored.toString("utf8");
		});
	} catch {
		return undefined;
	}
}

/** Remove only recognized content archives whose stored or legacy expiry passed. */
export function cleanupTemporaryOutputs(options: TemporaryOutputArchiveOptions = {}): number {
	const now = archiveNow(options);
	return archiveDirectories(options).reduce((removed, directory) => removed + cleanupArchivedDirectory(directory, now), 0);
}

function cleanupArchivedDirectory(directory: string, now: number): number {
	removeAbandonedTemporaries(directory);
	let names: string[];
	try {
		names = readdirSync(directory);
	} catch {
		return 0;
	}
	let removed = 0;
	for (const digest of new Set(names.flatMap((name) => OUTPUT_ARCHIVE_NAME_RE.exec(name)?.[1] ?? []))) {
		const path = outputArchivePath(directory, digest);
		const metadataPath = outputArchiveMetadataPath(directory, digest);
		const inspect = () => {
			const info = lstatSync(path, { throwIfNoEntry: false });
			const expiry = readArchiveExpiry(metadataPath, info?.mtimeMs);
			return { payload: info !== undefined, expired: (!info || info.isFile()) && expiry.valid && now > expiry.expiresAt };
		};
		try {
			// A fresh lease needs no lock. An archive commits its lease first, so one without a payload waits for its own expiry.
			if (!inspect().expired) continue;
			const deleted = withFileLocks([metadataPath], () => {
				const current = inspect();
				if (!current.expired) return false;
				if (current.payload) unlinkSync(path);
				try { unlinkSync(metadataPath); } catch { /* absent, or removed by a later pass */ }
				return current.payload;
			});
			if (deleted) removed += 1;
		} catch {
			// Concurrent resolution or cleanup is harmless.
		}
	}
	return removed;
}
