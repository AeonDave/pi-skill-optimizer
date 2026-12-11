import { tokenize, type Skill } from "../../src/skills.ts";

/** The original exhaustive duplicate search. Shared by development tests and the benchmark. */
export function exhaustiveDescriptionDuplicates(skills: readonly Skill[], threshold = 0.9): [string, string][] {
	const limit = Math.max(0.7, Math.min(1, threshold));
	const tokenSets = skills.map(({ description }) => new Set(tokenize(description)));
	const duplicates: [string, string][] = [];
	for (let index = 0; index < tokenSets.length; index++) {
		const terms = tokenSets[index]!;
		for (let previous = 0; previous < index; previous++) {
			const prior = tokenSets[previous]!;
			if (terms.size < 5 || prior.size < 5) continue;
			let overlap = 0;
			for (const term of terms) if (prior.has(term)) overlap++;
			if (overlap / (terms.size + prior.size - overlap) < limit) continue;
			duplicates.push([skills[index]!.name, skills[previous]!.name]);
			break;
		}
	}
	return duplicates;
}
