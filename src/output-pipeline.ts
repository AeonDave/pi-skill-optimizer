import type { OutputConfig } from "./config.ts";
import { hasMinimumSavings, isExcludedCommand, OUTPUT_LINE_SEPARATOR, reduceJsonArrayColumnar, reduceOutput, utf8ByteLength, validateExtractedOutput } from "./output.ts";
import type { ExtractionTelemetry, ProviderCacheTelemetry } from "./stats.ts";

export interface OutputExtraction {
	text: string;
	telemetry: ProviderCacheTelemetry;
}

export interface OutputReduction {
	text: string;
	removedChars: number;
	extractionOutcome?: Exclude<keyof ExtractionTelemetry, "attempts">;
	providerUsage?: ProviderCacheTelemetry;
}

/** One eligible text block: choose a strategy, validate savings, then archive before returning it. */
export async function reduceToolOutput(
	text: string,
	config: OutputConfig,
	ports: {
		command: string;
		signal: AbortSignal;
		/** Undefined means unavailable/failed extraction; cancellation rejects. */
		extract: () => Promise<OutputExtraction | undefined>;
		archive: (text: string) => string | undefined;
	},
): Promise<OutputReduction> {
	const result: OutputReduction = { text, removedChars: 0 };
	ports.signal.throwIfAborted();
	if (config.mode === "off" || !text.isWellFormed()) return result;
	const fromBytes = utf8ByteLength(text);
	if (fromBytes <= config.maxBytes && text.split(OUTPUT_LINE_SEPARATOR).length <= config.maxLines) return result;
	const limits = {
		maxLines: config.maxLines, maxBytes: config.maxBytes,
		minSavingsBytes: config.minSavingsBytes, minSavingsRatio: config.minSavingsRatio,
	};
	let reduction: { text: string; reduced: boolean } = reduceJsonArrayColumnar(text, limits);
	let strategy = "columnar";
	if (!reduction.reduced) {
		const wantsExtraction = config.mode === "extract" && config.model.trim().length > 0
			&& fromBytes >= config.extractMinBytes && !isExcludedCommand(ports.command, config.extractExclude);
		if (wantsExtraction) {
			const extraction = await ports.extract();
			ports.signal.throwIfAborted();
			result.providerUsage = extraction?.telemetry;
			if (extraction?.text) {
				const validated = validateExtractedOutput(text, extraction.text, { ...limits, smartOptions: limits });
				reduction = validated;
				strategy = validated.strategy;
				if (strategy === "extract") result.extractionOutcome = "accepted";
				else if (validated.rejectionReason === "insufficient-benefit") result.extractionOutcome = "fallbackSavings";
				else if (validated.rejectionReason === "empty-extraction") result.extractionOutcome = "fallbackError";
				else result.extractionOutcome = "fallbackEvidence";
			} else {
				reduction = reduceOutput(text, limits);
				strategy = "smart";
				result.extractionOutcome = "fallbackError";
			}
		} else {
			reduction = reduceOutput(text, limits);
			strategy = "smart";
		}
	}
	if (!reduction.reduced) return result;
	const render = (id: string): string => {
		const marker = `[skill-optimizer:${strategy}; full=${id}]`;
		// The columnar encoder emits one compact JSON object. Add the receipt inside
		// its closing brace without parsing the table again for both savings checks.
		return strategy === "columnar"
			? `${reduction.text.slice(0, -1)},"$recovery":${JSON.stringify(marker)}}`
			: `${reduction.text}\n${marker}`;
	};
	if (!hasMinimumSavings(fromBytes, utf8ByteLength(render(`sko:${"0".repeat(43)}`)), config.minSavingsBytes, config.minSavingsRatio)) return result;
	ports.signal.throwIfAborted();
	const archive = ports.archive(text);
	if (!archive) return result;
	result.text = render(archive);
	result.removedChars = Math.max(0, text.length - result.text.length);
	return result;
}
