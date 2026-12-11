/**
 * Run with `node --import tsx scripts/ranking-phrase-bench.ts`.
 * Diagnostic only. Hand-written labels, distinct evaluation domains, fixed settings,
 * no provider or personal catalog. Timing measures added mean work, never gates it.
 */
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { planSkillPrefetch, tokenize, type Skill } from "../src/skills.ts";
import { buildToolDiscoveryCatalog, searchToolDiscoveryCatalog } from "../src/tools.ts";

interface Match { name: string; score: number; lexical: boolean; exact: boolean }
interface Case { query: string; expected?: string; kind: "ordinary" | "direction" | "trap" | "negative" }

const WINDOW = 8;
const SCORE_RATIO = 0.9;

function pairs(text: string): Set<string> {
	const tokens = tokenize(text);
	return new Set(tokens.slice(1).map((token, index) => `${tokens[index]} ${token}`));
}

/** Fixed before evaluating either fixture. Keep exact top matches and the entire candidate set. */
function rerank(matches: readonly Match[], query: string, descriptions: ReadonlyMap<string, string>): readonly Match[] {
	const first = matches[0];
	if (!first || first.exact || !first.lexical || descriptions.has(query.trim())) return matches;
	const queryPairs = pairs(query);
	if (queryPairs.size === 0) return matches;
	const head: Array<{ match: Match; overlap: number }> = [];
	for (const match of matches.slice(0, WINDOW)) {
		if (match.exact || !match.lexical || match.score < SCORE_RATIO * first.score) break;
		let overlap = 0;
		for (const pair of pairs(descriptions.get(match.name) ?? "")) if (queryPairs.has(pair)) overlap++;
		head.push({ match, overlap });
	}
	if (head.length < 2) return matches;
	return [...head.sort((a, b) => b.overlap - a.overlap).map(({ match }) => match), ...matches.slice(head.length)];
}

function skillRank(catalog: readonly Skill[], query: string): readonly Match[] {
	return planSkillPrefetch(catalog, query).ranked.map((entry) => ({
		name: entry.skill.name, score: entry.score, lexical: entry.lexicalScore > 0, exact: entry.exactScore >= 8,
	}));
}

function validate(label: string, catalog: readonly Skill[], cases: readonly Case[]): void {
	const tools = buildToolDiscoveryCatalog(catalog.map(({ name, description }) => ({ name, description })));
	const descriptions = new Map(catalog.map(({ name, description }) => [name, description]));
	const toolRank = (query: string): readonly Match[] => {
		const terms = [...new Set(tokenize(query))].join(" ");
		return searchToolDiscoveryCatalog(tools, query, { pageSize: 50 }).results.map((entry) => ({
			name: entry.name, score: entry.score, lexical: entry.score > 0,
			exact: terms === [...new Set(tokenize(entry.name))].join(" "),
		}));
	};
	for (const [engine, rank] of [["skill", (query: string) => skillRank(catalog, query)], ["tool", toolRank]] as const) {
		const paired = cases.map((item) => {
			const before = rank(item.query);
			const after = rerank(before, item.query, descriptions);
			const names = (matches: readonly Match[]) => matches.map(({ name }) => name);
			assert.deepEqual(names(after).sort(), names(before).sort(), "candidate membership must be preserved");
			assert.deepEqual(rerank(before, item.query, descriptions), after, "repeat runs must be deterministic");
			const position = (matches: readonly Match[]) => matches.findIndex(({ name, score }) => score > 0 && name === item.expected) + 1;
			return { ...item, before, position: [position(before), position(after)], promoted: [before[0]?.name, after[0]?.name],
				signal: [before.some(({ score }) => score > 0), after.some(({ score }) => score > 0)] };
		});
		const positives = paired.filter(({ expected }) => expected);
		const negatives = paired.filter(({ expected }) => !expected);
		const metricsFor = (side: number) => ({
			top1: `${positives.filter(({ position }) => position[side] === 1).length}/${positives.length}`,
			top5: `${positives.filter(({ position }) => position[side]! > 0 && position[side]! <= 5).length}/${positives.length}`,
			mrr: +(positives.reduce((sum, { position }) => sum + (position[side] ? 1 / position[side]! : 0), 0) / positives.length).toFixed(3),
			signaledNegatives: `${negatives.filter(({ signal }) => signal[side]).length}/${negatives.length}`,
		});
		const metrics = { baseline: metricsFor(0), orderedPairs: metricsFor(1) };
		const changes = paired.filter(({ promoted }) => promoted[0] !== promoted[1])
			.map(({ query, kind, expected, promoted }) => ({ query, kind, expected, promoted }));
		const repeats = 100;
		const start = performance.now();
		for (let repeat = 0; repeat < repeats; repeat++) {
			for (const item of paired) rerank(item.before, item.query, descriptions);
		}
		const calls = repeats * paired.length;
		const meanAddedUs = (performance.now() - start) * 1000 / calls;
		const signaledNegatives = negatives.filter(({ signal }) => signal[0]).map(({ query }) => query);
		console.log(JSON.stringify({ label, engine, catalog: catalog.length, metrics, changes, signaledNegatives,
			addedLatency: { calls, meanUs: +meanAddedUs.toFixed(2) } }));
	}
}

function skills(entries: Array<[string, string]>): Skill[] {
	return entries.map(([name, description]) => ({ name, description, location: "" }));
}

const development = skills([
	["library-catalog-import", "Convert a bibliography from a spreadsheet into a library catalog."],
	["library-catalog-export", "Convert a bibliography from a library catalog into a spreadsheet."],
	["incident-sheet-intake", "Convert a customer intake form into a weekly incident report."],
	["incident-sheet-digest", "Convert a weekly incident report into a customer intake form."],
	["image-mosaic", "Combine several photographs into a contact sheet with rows and columns."],
	["image-separation", "Divide the photographs in a contact sheet into individual files."],
	["invoice-review", "Check billing totals, tax rates, and payment due dates."],
	["mobile-changelog", "Edit customer-facing notes for a mobile release and review approved wording."],
	["manual-editing", "Format user manuals. Mobile release notes are outside the scope of this guide."],
]);

validate("development", development, [
	{ query: "Convert a bibliography from a spreadsheet into a library catalog.", expected: "library-catalog-import", kind: "direction" },
	{ query: "Convert a bibliography from a library catalog into a spreadsheet.", expected: "library-catalog-export", kind: "direction" },
	{ query: "Convert customer intake form to weekly incident report", expected: "incident-sheet-intake", kind: "direction" },
	{ query: "Convert weekly incident report to customer intake form", expected: "incident-sheet-digest", kind: "direction" },
	{ query: "Combine photographs in a grid of rows and columns", expected: "image-mosaic", kind: "ordinary" },
	{ query: "Look up payment due dates and tax rates", expected: "invoice-review", kind: "ordinary" },
	{ query: "mobile release notes", expected: "mobile-changelog", kind: "trap" },
	{ query: "image-separation", expected: "image-separation", kind: "ordinary" },
	{ query: "", kind: "negative" },
	{ query: "quinoa with cumin", kind: "negative" },
	{ query: "reimbursement for domestic travel", kind: "negative" },
]);

// Separate topics and phrasing. Both sets use the fixed settings declared above.
const heldOut = skills([
	["subtitle-retimer", "Adjust subtitle timing and repair overlaps after a video is edited."],
	["caption-localization", "Translate spoken subtitles and captions for audiences in a different language."],
	["paper-archive", "Record the binding condition of donated books and store them in archival boxes."],
	["warehouse-scan", "Convert an inventory from a printed manifest to a barcode ledger."],
	["warehouse-print", "Convert an inventory from a barcode ledger to a printed manifest."],
	["audio-delivery", "Convert a stereo podcast mix into a mono preview for listening tests."],
	["audio-rehearsal", "Convert a mono preview into a stereo podcast mix and check the result."],
	["color-palette-import", "Move brand color swatches from a web stylesheet into a design notebook."],
	["color-palette-export", "Move brand color swatches from a design notebook into a web stylesheet."],
	["invoice-archival", "File vendor invoices under project codes and save a dated copy."],
	["reimbursement-claims", "Submit employee travel claims. Do not file vendor invoices using this workflow."],
]);

validate("separate evaluation", heldOut, [
	{ query: "Create a ledger of barcodes using a printed inventory manifest", expected: "warehouse-scan", kind: "direction" },
	{ query: "Use a barcode ledger to print an inventory manifest for the warehouse", expected: "warehouse-print", kind: "direction" },
	{ query: "Make a stereo podcast mix from a mono preview", expected: "audio-rehearsal", kind: "direction" },
	{ query: "Preview the stereo podcast in mono for a listening test", expected: "audio-delivery", kind: "direction" },
	{ query: "Send brand color swatches from the design notebook to the web stylesheet", expected: "color-palette-export", kind: "direction" },
	{ query: "Correct subtitle timing after the video cut", expected: "subtitle-retimer", kind: "ordinary" },
	{ query: "Translate spoken captions for another audience", expected: "caption-localization", kind: "ordinary" },
	{ query: "Record the binding condition of donated books", expected: "paper-archive", kind: "ordinary" },
	{ query: "File vendor invoices", expected: "invoice-archival", kind: "trap" },
	{ query: "paper-archive", expected: "paper-archive", kind: "ordinary" },
	{ query: " ", kind: "negative" },
	{ query: "Calibrate a pressure gauge", kind: "negative" },
	{ query: "Bake an almond cake", kind: "negative" },
	{ query: "ZQMWN", kind: "negative" },
]);
