import { isUtf8 } from "node:buffer";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
	searchSkillCatalog,
	type Skill,
	type SkillSearchOptions,
	type SkillSearchResult,
} from "./skills.ts";

export interface SkillRegistryInput {
	name: string;
	description: string;
	filePath: string;
	baseDir: string;
}

export interface SkillResource {
	name: string;
	description: string;
	content: string;
}

export interface SkillLocationAction {
	name: string;
	location: string;
}

export interface SkillResourceFile {
	name: string;
	relativePath: string;
	content: string;
}

export interface SkillRegistryOptions {
	maxResourceBytes?: number;
}

export interface SkillRegistry {
	readonly skills: readonly Skill[];
	search(query: string, options?: SkillSearchOptions): SkillSearchResult;
	loadExact(name: string): SkillResource;
	loadResource(name: string, relativePath: string): SkillResourceFile;
	locateExact(name: string): SkillLocationAction;
}

function containedPath(baseDir: string, filePath: string): string {
	const absoluteBase = resolve(baseDir);
	const candidate = resolve(isAbsolute(filePath) ? filePath : resolve(baseDir, filePath));
	const lexicalRelation = relative(absoluteBase, candidate);
	if (!lexicalRelation || lexicalRelation === ".." || lexicalRelation.startsWith(`..${sep}`) || isAbsolute(lexicalRelation)) {
		throw new Error("Skill resource escapes its registered base directory");
	}
	const realBase = realpathSync.native(absoluteBase);
	const realFile = realpathSync.native(candidate);
	const relation = relative(realBase, realFile);
	if (!relation || relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation)) {
		throw new Error("Skill resource escapes its registered base directory");
	}
	const stats = statSync(realFile);
	if (!stats.isFile()) throw new Error("Skill resource is not a regular file");
	return realFile;
}

export function createSkillRegistry(
	inputs: readonly SkillRegistryInput[],
	options: SkillRegistryOptions = {},
): SkillRegistry {
	const maxResourceBytes = Math.max(1, Math.trunc(options.maxResourceBytes ?? 1_048_576));
	if (!Number.isSafeInteger(maxResourceBytes)) throw new RangeError("Skill resource byte cap must be finite");
	const records = new Map<string, SkillRegistryInput>();
	for (const input of inputs) {
		const name = input.name.trim();
		if (!name) throw new TypeError("Skill registry names must be non-empty");
		if (records.has(name)) throw new TypeError(`Duplicate skill registry name: ${name}`);
		records.set(name, {
			name,
			description: input.description,
			filePath: input.filePath,
			baseDir: input.baseDir,
		});
	}
	const skills = Object.freeze([...records.values()].map((record): Skill => Object.freeze({
		name: record.name,
		description: record.description,
		location: "",
	})));
	const getRecord = (name: string): SkillRegistryInput => {
		const record = records.get(name);
		if (!record) throw new RangeError(`Unknown skill name: ${name}`);
		return record;
	};
	const resolveRecord = (record: SkillRegistryInput): string => containedPath(record.baseDir, record.filePath);
	const readBounded = (location: string): string => {
		const fd = openSync(location, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
		try {
			const stats = fstatSync(fd);
			if (!stats.isFile()) throw new Error("Skill resource is not a regular file");
			if (stats.size > maxResourceBytes) throw new RangeError(`Skill resource exceeds ${maxResourceBytes} bytes`);

			const buffer = Buffer.allocUnsafe(Math.min(maxResourceBytes + 1, 64 * 1024));
			const chunks: Buffer[] = [];
			let size = 0;
			while (size <= maxResourceBytes) {
				// One extra byte distinguishes a file exactly at the limit from growth after fstat.
				const count = readSync(fd, buffer, 0, Math.min(buffer.length, maxResourceBytes + 1 - size), null);
				if (count === 0) {
					const bytes = Buffer.concat(chunks, size);
					if (!isUtf8(bytes)) throw new TypeError("Skill resource must be valid UTF-8 text");
					return bytes.toString("utf8");
				}
				chunks.push(Buffer.from(buffer.subarray(0, count)));
				size += count;
			}
			throw new RangeError(`Skill resource exceeds ${maxResourceBytes} bytes`);
		} finally {
			closeSync(fd);
		}
	};
	return Object.freeze({
		skills,
		search(query: string, searchOptions: SkillSearchOptions = {}): SkillSearchResult {
			return searchSkillCatalog(skills, query, searchOptions);
		},
		loadExact(name: string): SkillResource {
			const record = getRecord(name);
			const location = resolveRecord(record);
			return {
				name: record.name,
				description: record.description,
				content: readBounded(location),
			};
		},
		loadResource(name: string, relativePath: string): SkillResourceFile {
			const record = getRecord(name);
			if (!relativePath || isAbsolute(relativePath)) {
				throw new TypeError("Skill resource path must be relative");
			}
			const skillRoot = dirname(resolveRecord(record));
			const location = containedPath(skillRoot, resolve(skillRoot, relativePath));
			return {
				name: record.name,
				relativePath,
				content: readBounded(location),
			};
		},
		locateExact(name: string): SkillLocationAction {
			const record = getRecord(name);
			return { name: record.name, location: resolveRecord(record) };
		},
	});
}
