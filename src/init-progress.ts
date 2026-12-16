import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { InitActivity } from "./init-worker.ts";

type WidgetUI = Pick<ExtensionContext["ui"], "setWidget">;

export interface InitProgress {
	startAttempt(label: string, attempt: number): void;
	activity(kind: InitActivity): void;
	/** Cumulative skills committed during this init, excluding already-current cards. */
	saved(count: number): void;
	dispose(): void;
}

export type InitSuccess = { total: number; added: number; updated: number; removed: number; scopeRepair: boolean; usageRemoved?: number };

const WIDGET_KEY = "skill-optimizer-init";
const MAX_COUNTER = Number.MAX_SAFE_INTEGER;

function count(value: number, maximum = MAX_COUNTER): number {
	return Number.isFinite(value) ? Math.max(0, Math.min(maximum, Math.floor(value))) : 0;
}

/** Plain, bounded UI labels: no terminal controls, bidi overrides or malformed UTF-16. */
function label(value: string, maximum: number): string {
	const safe = value
		.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, " ")
		.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, "\uFFFD")
		.replace(/\s+/gu, " ")
		.trim();
	if (safe.length <= maximum) return safe;
	let end = maximum - 3;
	if (/[\uD800-\uDBFF]/u.test(safe[end - 1] ?? "")) end -= 1;
	return `${safe.slice(0, end)}...`;
}

function elapsed(start: number): string {
	const seconds = Math.max(0, Math.floor((Date.now() - start) / 1_000));
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

function display(ui: WidgetUI, lines?: string[]): void {
	try {
		ui.setWidget(WIDGET_KEY, lines, { placement: "aboveEditor" });
	} catch {
		// A missing or torn-down UI must never interrupt a checkpoint.
	}
}

/** Pi's TUI notifications stay in the transcript. A successful init needs only a brief receipt. */
export function showInitSuccess(ui: WidgetUI, result: InitSuccess, startedAt: number): () => void {
	const duration = elapsed(startedAt);
	const skills = result.total;
	const summary = result.added || result.updated || result.removed
		? `+${result.added} ~${result.updated} -${result.removed}`
		: result.scopeRepair ? "scope repaired" : "already current";
	const usage = result.usageRemoved ? ` · usage -${result.usageRemoved}` : "";
	display(ui, [`skill-optimizer · ${skills} ${skills === 1 ? "skill" : "skills"} ready · ${summary}${usage}${duration === "0s" ? "" : ` · ${duration}`}`]);
	const dismiss = (): void => {
		if (timer === undefined) return;
		clearTimeout(timer);
		timer = undefined;
		display(ui);
	};
	let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(dismiss, 3_000);
	timer.unref?.();
	return dismiss;
}

/** Only saved checkpoints advance progress. Stream events update the next heartbeat. */
export function createInitProgress(
	ui: WidgetUI,
	options: { total: number; catalogTotal: number; model: string; startedAt: number },
): InitProgress {
	const catalogTotal = count(options.catalogTotal);
	const total = count(options.total, catalogTotal);
	const model = label(options.model, 24);
	let saved = 0;
	let batch = "";
	let phase = "preparing";
	let lastActivity = options.startedAt;
	let disposed = false;
	const render = (): void => {
		if (disposed) return;
		const percent = total ? Math.floor(saved * 100 / total) : 0;
		const coverage = total < catalogTotal ? ` · ${catalogTotal - total + saved}/${catalogTotal} current` : "";
		const quiet = Date.now() - lastActivity >= 15_000 ? ` · quiet ${elapsed(lastActivity)}` : "";
		display(ui, [
			`skill-optimizer · ${percent}% · ${saved}/${total} saved${coverage} · ${elapsed(options.startedAt)}`,
			`${batch}${model} · ${phase}${quiet} · /skill-optimizer cancel`,
		]);
	};
	render();
	const timer = setInterval(render, 1_000);
	timer.unref?.();
	return {
		startAttempt(batchLabel, attempt) {
			if (disposed) return;
			batch = `batch ${label(batchLabel, 16)} · ${attempt > 1 ? `try ${count(attempt)} · ` : ""}`;
			phase = "waiting";
			lastActivity = Date.now();
			render();
		},
		activity(kind) {
			if (disposed) return;
			lastActivity = Date.now();
			if (kind === "thinking") phase = "thinking";
			if (kind === "text") phase = "generating";
		},
		saved(committed) {
			if (disposed) return;
			saved = Math.max(saved, count(committed, total));
			phase = "saved";
			render();
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			clearInterval(timer);
			display(ui);
		},
	};
}
