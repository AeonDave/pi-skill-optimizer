import type { Skill } from "@earendil-works/pi-coding-agent";
import type { ProfileWrite, StoredProfile } from "./persistence.ts";
import {
	diffSkills,
	hashSkill,
	EMPTY_PROFILE,
	mergeProfiles,
	pruneProfileNames,
	splitProfileByScope,
	type SkillOptimizerProfile,
} from "./profile.ts";

function pickKeys(record: Record<string, string>, keep: (name: string) => boolean): Record<string, string> {
	return Object.fromEntries(Object.entries(record).filter(([name]) => keep(name)));
}

function ownedProfileNames(profile: SkillOptimizerProfile): Set<string> {
	return new Set([
		...profile.critical,
		...Object.keys(profile.queries),
		...Object.keys(profile.negativeHints),
		...Object.keys(profile.activation ?? {}),
		...Object.keys(profile.catalog?.cards ?? {}),
		...Object.values(profile.clusters).flat(),
	]);
}

function storedNames(stored: StoredProfile | undefined): Set<string> {
	if (!stored?.exists) return new Set();
	return new Set([
		...Object.keys(stored.hashes),
		...ownedProfileNames(stored.profile),
	]);
}

function hasGeneratedOwner(stored: StoredProfile | undefined, name: string): boolean {
	return !!stored?.exists && (Object.hasOwn(stored.hashes, name)
		|| Object.hasOwn(stored.profile.catalog?.cards ?? {}, name));
}

type RetainedScope = Pick<StoredProfile, "profile" | "hashes">;

// Keep hidden or manual overrides outside the merged, name-keyed working set.
function retain(stored: StoredProfile | undefined, names: ReadonlySet<string>): RetainedScope | undefined {
	if (!stored || !names.size) return;
	return {
		profile: splitProfileByScope(stored.profile, names).project,
		hashes: pickKeys(stored.hashes, name => names.has(name)),
	};
}

/** Detect profile/hash ownership that no longer matches Pi's current skill scope. */
export function needsProfileScopeRepair(options: {
	paths: { global: string; project: string };
	projectNames: ReadonlySet<string>;
	loadedNames?: ReadonlySet<string>;
	overrides?: ReadonlySet<string>;
	global: StoredProfile;
	project?: StoredProfile;
}): boolean {
	if (options.paths.global === options.paths.project) return false;
	if (options.projectNames.size > 0 && !options.project?.exists) return true;
	for (const name of storedNames(options.global)) {
		if (options.projectNames.has(name) && !options.overrides?.has(name)) return true;
	}
	for (const name of storedNames(options.project)) {
		if (!options.projectNames.has(name) && (!options.loadedNames
			|| (options.loadedNames.has(name) && hasGeneratedOwner(options.project, name)))) return true;
	}
	return false;
}

/** Plan from Pi's eligible catalog only. Status and init must agree even on interrupted migrations. */
export function planInitProfile(
	skills: readonly Skill[],
	paths: { global: string; project: string },
	global: StoredProfile,
	project: StoredProfile | undefined,
	initVersion: number,
	keepMissing = false,
) {
	const local = paths.global !== paths.project && project?.exists ? project : undefined;
	const loadedNames = new Set(skills.map(({ name }) => name));
	const loadedProjectNames = new Set(paths.global === paths.project ? []
		: skills.filter((skill) => skill.sourceInfo.scope === "project").map(({ name }) => name));
	const projectNames = new Set(loadedProjectNames);
	// Pi exposes only the winner of a name collision. A different source is not
	// evidence that the global skill moved into this project.
	const overrides = new Set(skills.filter(({ name, description }) =>
		loadedProjectNames.has(name) && hasGeneratedOwner(global, name)
		&& (global.hashes[name] ?? global.profile.catalog?.cards[name]?.sourceHash) !== hashSkill(name, description)
	).map(({ name }) => name));
	const scopeRepair = needsProfileScopeRepair({
		paths, projectNames: loadedProjectNames, loadedNames, global, project: local, overrides,
	});
	const globalNames = storedNames(global);
	const localNames = storedNames(local);
	const retainedNames = new Set<string>();
	for (const name of localNames) {
		if (loadedProjectNames.has(name)) continue;
		const manualOnly = !hasGeneratedOwner(local, name);
		if (loadedNames.has(name)) {
			// A local hint for a global skill is not evidence that the skill moved.
			if (manualOnly) retainedNames.add(name);
		} else if (keepMissing || manualOnly) {
			if (globalNames.has(name)) retainedNames.add(name);
			else projectNames.add(name);
		}
	}

	const shadowedGlobal = new Set(overrides);
	const shadowedProject = new Set(retainedNames);
	const migrationNames = new Set<string>();
	for (const { name } of skills) {
		const isProject = loadedProjectNames.has(name);
		const owner = isProject ? local : global;
		const opposite = isProject ? global : local;
		const owned = hasGeneratedOwner(owner, name);
		const misplaced = !overrides.has(name) && hasGeneratedOwner(opposite, name);
		// Prefer the actual owner when both files have generated data. Otherwise
		// the file carrying the existing generation supplies the migration version.
		if (owned && misplaced) (isProject ? shadowedGlobal : shadowedProject).add(name);
		const previous = !owned && misplaced ? opposite : owner;
		if (!previous?.exists || previous.initVersion !== initVersion) migrationNames.add(name);
	}
	const globalBase = pruneProfileNames(global.profile, shadowedGlobal);
	const baseProfile = local ? mergeProfiles(globalBase, pruneProfileNames(local.profile, shadowedProject)) : globalBase;
	const storedHashes = local ? {
		...pickKeys(global.hashes, (name) => !shadowedGlobal.has(name)),
		...pickKeys(local.hashes, (name) => !shadowedProject.has(name)),
	} : global.hashes;
	// Names shared by both files cannot round-trip in one merged record.
	const retainedProject = retain(local, retainedNames);
	const retainedGlobal = retain(global, overrides);
	const { changed: sourceDiff, removed: removedHashes, hashes: loadedHashes } = diffSkills(skills, storedHashes);
	// Manual hints have no source to invalidate. Keep them until replacement succeeds.
	const sourceChanges = sourceDiff.filter(name => hasGeneratedOwner(local, name)
		|| (!overrides.has(name) && hasGeneratedOwner(global, name)));
	const hashes = keepMissing ? { ...storedHashes, ...loadedHashes } : loadedHashes;
	const cards = baseProfile.catalog?.cards ?? {};
	// Migrations can leave cards without hashes and hashes without usable cards.
	const removed = keepMissing ? [] : [...new Set([
		...removedHashes,
		...Object.keys(cards).filter((name) => !Object.hasOwn(loadedHashes, name)),
	])];
	const pending = new Set(sourceDiff);
	const targetSkills = skills
		.filter(({ name }) => migrationNames.has(name) || pending.has(name) || !Object.hasOwn(cards, name)
			|| cards[name].sourceHash !== loadedHashes[name])
		.map(({ name, description }) => ({ name, description }));
	const changed = targetSkills.map(({ name }) => name);
	const added = changed.filter((name) => !Object.hasOwn(storedHashes, name)).length;
	return {
		baseProfile, storedHashes, hashes, sourceChanges, forceFull: migrationNames.size > 0, targetSkills, changed, removed,
		projectNames, retainedGlobal, retainedProject, scopeRepair,
		summary: { total: skills.length, added, updated: changed.length - added, removed: removed.length, scopeRepair },
	};
}

/** Build the complete global/project checkpoint from one merged profile snapshot. */
export function buildInitProfileWrites(options: {
	paths: { global: string; project: string };
	profile: SkillOptimizerProfile;
	hashes: Record<string, string>;
	skillCount: number;
	projectNames: ReadonlySet<string>;
	globalRevision: string | null;
	projectRevision: string | null;
	projectExists: boolean;
	retainedProject?: RetainedScope;
	retainedGlobal?: RetainedScope;
}): ProfileWrite[] {
	const split = options.paths.project !== options.paths.global && options.projectNames.size > 0;
	if (!split) {
		const writes: ProfileWrite[] = [{
			path: options.paths.global,
			profile: options.profile,
			skillCount: options.skillCount,
			hashes: options.hashes,
			expectedRevision: options.globalRevision,
		}];
		if (options.paths.project !== options.paths.global && options.projectExists) {
			const hashes = options.retainedProject?.hashes ?? {};
			writes.push({
				path: options.paths.project,
				profile: options.retainedProject?.profile ?? EMPTY_PROFILE,
				skillCount: Object.keys(hashes).length,
				hashes,
				expectedRevision: options.projectRevision,
			});
		}
		return writes;
	}
	const scoped = splitProfileByScope(options.profile, options.projectNames);
	const globalHashes = { ...pickKeys(options.hashes, (name) => !options.projectNames.has(name)), ...options.retainedGlobal?.hashes };
	const projectHashes = { ...pickKeys(options.hashes, (name) => options.projectNames.has(name)), ...options.retainedProject?.hashes };
	return [
		{
			path: options.paths.global,
			profile: options.retainedGlobal ? mergeProfiles(scoped.global, options.retainedGlobal.profile) : scoped.global,
			skillCount: Object.keys(globalHashes).length,
			hashes: globalHashes,
			expectedRevision: options.globalRevision,
		},
		{
			path: options.paths.project,
			profile: options.retainedProject ? mergeProfiles(scoped.project, options.retainedProject.profile) : scoped.project,
			skillCount: Object.keys(projectHashes).length,
			hashes: projectHashes,
			expectedRevision: options.projectRevision,
		},
	];
}
