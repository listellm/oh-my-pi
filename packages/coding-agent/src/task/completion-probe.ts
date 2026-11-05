/**
 * Periodic completion estimates for running subagents.
 *
 * On the {@link PROBE_DELAYS_MS} backoff schedule the `smol` role's model is asked
 * how complete a subagent's task is, from bounded notes on its assignment and recent
 * activity. It never sees the subagent's conversation, so an estimate costs the same
 * however long the run gets. The reply is one JSON line
 * `{"pct": 40, "stage": "…", "watch": "…"}` (see {@link parseCompletionEstimate}):
 * the percentage feeds `AgentProgress.completionPercent`, the stage
 * `AgentProgress.stage` (the running row's label) and the watch hint
 * `AgentProgress.watch` (what the job widget author should chart).
 *
 * The notes carry the run's previous estimate and the tool calls the agent is still
 * streaming: a long `write` shows no other activity until it finishes, so without it
 * the estimate stalls near 0% for minutes.
 */
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import {
	formatDuration,
	isInteractiveHost,
	isRecord,
	jsonContainerEnd,
	logger,
	sanitizeText,
	truncate,
} from "@oh-my-pi/pi-utils";
import { extractTextContent } from "../commit/utils";
import type { Settings } from "../config/settings";
import { redactWidgetSample } from "../job-widgets/author";
import completionProbePrompt from "../prompts/system/subagent-completion-probe.md" with { type: "text" };
import type { AgentSession } from "../session/agent-session";
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "../secrets/settings";
import { journalCompletion } from "../session/model-usage-journal";
import { completeSideRequest } from "../session/side-request";
import { truncateTinyMessage } from "../tiny/message-preproc";
import { cfgTaskCompletionProbe } from "./settings";
import type { AgentProgress } from "./task-details";

/**
 * Wait before each successive probe: early estimates come quickly, long runs back
 * off to one side request an hour. The last entry repeats.
 */
const PROBE_DELAYS_MS = [2, 5, 10, 30, 60].map(minutes => minutes * 60_000);
/** Longest notes sent to the model, in characters. */
const MAX_NOTES_CHARS = 6000;
/** The reply is one short JSON line; the cap only stops a runaway answer. */
const MAX_PROBE_TOKENS = 256;

/**
 * Whether a subagent spawned by a session at `parentDepth` gets completion probes.
 * Only the interactive TUI shows the estimate, so print/RPC/ACP/SDK hosts never pay
 * for it, and only the main agent's direct subagents (`parentDepth` 0) are probed.
 * Callers: the task executor and eval workpool, when building a run monitor.
 */
export function isCompletionProbeEnabled(settings: Settings, parentDepth: number): boolean {
	return parentDepth === 0 && isInteractiveHost() && cfgTaskCompletionProbe.get(settings);
}

/** Inputs for {@link startCompletionProbe}. */
export interface CompletionProbeOptions {
	/** The run's current session; probing skips ticks while it is absent or idle. */
	session: () => AgentSession | null;
	/** The run's live progress, the source of the notes. */
	progress: () => AgentProgress;
	/** Stops the timer and cancels an in-flight probe. */
	signal: AbortSignal;
	/** Receives each parsed estimate with the side request's cost in USD. */
	onEstimate: (estimate: CompletionEstimate, cost: number) => void;
}

/** One parsed probe reply. */
export interface CompletionEstimate {
	/** Whole-number completion, 0–100. */
	percent: number;
	/** Short label for the task's current work item; ≤ {@link MAX_STAGE_CHARS} chars, one line. */
	stage?: string;
	/** Which output or metric shows the agent's progress and what target; ≤ {@link MAX_WATCH_CHARS} chars, one line. */
	watch?: string;
}

/** Longest stage line kept from a probe reply. */
export const MAX_STAGE_CHARS = 80;
/** Longest watch hint kept from a probe reply. */
export const MAX_WATCH_CHARS = 200;

function clampPercent(value: number): number {
	return Math.min(100, Math.max(0, Math.round(value)));
}

/**
 * Extract a 0–100 percentage from a probe reply (`"40%"`, `"~65 %"`, `"Roughly 70%."`).
 * Returns `undefined` when the reply carries no percentage.
 */
export function parseCompletionPercent(reply: string): number | undefined {
	const match = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(reply);
	if (!match) return undefined;
	const value = Number(match[1]);
	if (!Number.isFinite(value)) return undefined;
	return clampPercent(value);
}

/** A free-text reply field as one sanitized line of at most `max` chars; `undefined` when empty or not a string. */
function replyLine(value: unknown, max: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const line = sanitizeText(value).replace(/\s+/g, " ").trim();
	if (line.length === 0) return undefined;
	return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** `pct` as a number (`40`, `40.5`) or a numeric string (`"40"`, `"40%"`). */
function replyPercent(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? clampPercent(value) : undefined;
	if (typeof value !== "string") return undefined;
	const match = /^\s*(\d{1,3}(?:\.\d+)?)\s*%?\s*$/.exec(value);
	return match ? clampPercent(Number(match[1])) : undefined;
}

/**
 * Balanced `{…}` spans of `text`, outermost first in reading order. String
 * literals are skipped so braces inside a stage line do not split the object.
 */
function jsonObjectSpans(text: string): string[] {
	const spans: string[] = [];
	for (let start = text.indexOf("{"); start !== -1;) {
		const end = jsonContainerEnd(text, start);
		if (end === -1) break;
		spans.push(text.slice(start, end));
		start = text.indexOf("{", end);
	}
	return spans;
}

/**
 * Parse a probe reply: the JSON line `{"pct": 40, "stage": "…", "watch": "…"}`,
 * also when wrapped in a code fence or surrounded by prose. `pct` is clamped to
 * 0–100; `stage` and `watch` are flattened to one line and capped at
 * {@link MAX_STAGE_CHARS} / {@link MAX_WATCH_CHARS}. A reply without a usable
 * JSON `pct` falls back to a plain percentage (`40%`, see
 * {@link parseCompletionPercent}), keeping any stage/watch the JSON carried.
 * Returns `undefined` when no percentage can be read.
 */
export function parseCompletionEstimate(reply: string): CompletionEstimate | undefined {
	let stage: string | undefined;
	let watch: string | undefined;
	for (const span of jsonObjectSpans(reply)) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(span);
		} catch {
			continue;
		}
		if (!isRecord(parsed)) continue;
		stage ??= replyLine(parsed.stage, MAX_STAGE_CHARS);
		watch ??= replyLine(parsed.watch, MAX_WATCH_CHARS);
		const percent = replyPercent(parsed.pct ?? parsed.percent);
		if (percent !== undefined) {
			return {
				percent,
				...(stage !== undefined ? { stage } : {}),
				...(watch !== undefined ? { watch } : {}),
			};
		}
	}
	const percent = parseCompletionPercent(reply);
	if (percent === undefined) return undefined;
	return { percent, ...(stage !== undefined ? { stage } : {}), ...(watch !== undefined ? { watch } : {}) };
}

/** A tool call the agent is still generating when the probe fires. */
interface InflightToolCall {
	name: string;
	path?: string;
	chars: number;
}

/** Tool calls in the session's in-flight assistant message, which progress does not list yet. */
function inflightToolCalls(session: AgentSession): InflightToolCall[] {
	const message = session.agent.state.streamMessage;
	if (message?.role !== "assistant") return [];
	const calls: InflightToolCall[] = [];
	for (const block of message.content) {
		if (block.type !== "toolCall") continue;
		const path = block.arguments?.path;
		calls.push({
			name: block.name,
			path: typeof path === "string" ? path : undefined,
			chars: (getStreamingPartialJson(block) ?? JSON.stringify(block.arguments ?? {})).length,
		});
	}
	return calls;
}

/**
 * The user turn of a probe: the assignment and recent activity as JSON. Every field is redacted
 * before it is cut, so a cut never leaves part of a secret the redaction would have matched.
 */
function buildProbeNotes(
	session: AgentSession,
	progress: AgentProgress,
	previous: (CompletionEstimate & { at: number }) | undefined,
): string {
	const redact = (text: string): string =>
		redactWidgetSample(text, value => session.obfuscator?.obfuscate(value) ?? value);
	const note = (text: string | undefined, max: number): string | undefined => text && truncate(redact(text), max);
	// Argument previews arrive already cut to one row: the severed last word may be part of a secret.
	const args = (preview: string | undefined): string | undefined => note(preview?.replace(/\S*…$/, "…"), 200);
	const notes = {
		assignment: truncateTinyMessage(redact(progress.assignment ?? progress.task)),
		previous: previous && {
			percent: previous.percent,
			stage: note(previous.stage, MAX_STAGE_CHARS),
			watch: note(previous.watch, MAX_WATCH_CHARS),
			ago: formatDuration(Date.now() - previous.at),
		},
		currentTool: progress.currentTool,
		currentToolArgs: args(progress.currentToolArgs),
		currentToolIntent: note(progress.currentToolIntent, 300),
		intent: note(progress.lastIntent, 300),
		inflight: inflightToolCalls(session)
			.slice(0, 8)
			.map(call => ({ ...call, path: note(call.path, 256) })),
		recentTools: progress.recentTools.slice(0, 4).map(tool => ({
			tool: tool.tool,
			intent: note(tool.intent, 200),
			args: args(tool.args),
			isError: tool.isError,
		})),
		recentOutput: progress.recentOutput.slice(0, 8).map(line => note(line, 300)),
	};
	return truncate(JSON.stringify(notes), MAX_NOTES_CHARS);
}

/**
 * Probe the run's session on the {@link PROBE_DELAYS_MS} schedule until `signal`
 * aborts. Each delay counts from the end of the previous probe, so probes never
 * overlap. A tick that finds the session idle is skipped; failures are logged.
 * Both still advance the schedule.
 */
export function startCompletionProbe(options: CompletionProbeOptions): void {
	const { signal } = options;
	if (signal.aborted) return;
	let step = 0;
	let timer: NodeJS.Timeout | undefined;
	let previous: (CompletionEstimate & { at: number }) | undefined;
	const probe = async (): Promise<void> => {
		const session = options.session();
		if (!session?.isStreaming || signal.aborted) return;
		try {
			const { settings, modelRegistry, sessionId } = session;
			const notes = buildProbeNotes(session, options.progress(), previous);
			const journal = journalCompletion(session.sessionManager, { purpose: "task-completion-probe", role: "smol" });
			let cost = 0;
			const response = await withCredentialRedaction(isSecretsScannerEnabled(cfgSecretsEnabled.get(settings)), () =>
				completeSideRequest(
					{
						settings,
						modelRegistry,
						sessionId: () => sessionId,
						telemetry: () => session.agent.telemetry,
						costGate: () => session.costGate,
						getSessionProvider: () => session.model?.provider,
						prepareStreamOptions: (streamOptions, provider) =>
							session.prepareSimpleStreamOptions(streamOptions, provider),
						// Only the reply is journaled: the notes are never stored.
						onUsage: message => {
							cost += message.usage.cost.total;
							journal?.(message);
						},
					},
					{
						role: "smol",
						systemPrompt: completionProbePrompt,
						prompt: notes,
						maxTokens: MAX_PROBE_TOKENS,
						routingSessionId: `${sessionId}-completion-probe`,
						oneshotKind: "task_completion_probe",
						// Notes meant for an on-device model never move on to an online one.
						localBoundary: true,
					},
					signal,
				),
			);
			if (!response) return;
			const rawReply = extractTextContent(response);
			const replyText = session.obfuscator?.deobfuscate(rawReply) ?? rawReply;
			const estimate = parseCompletionEstimate(replyText);
			if (signal.aborted) return;
			if (estimate === undefined) {
				logger.debug("Subagent completion probe reply had no percentage", { reply: replyText.slice(0, 200) });
				return;
			}
			previous = { ...estimate, at: Date.now() };
			options.onEstimate(estimate, cost);
		} catch (error) {
			if (!signal.aborted) {
				logger.debug("Subagent completion probe failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	};
	const schedule = (): void => {
		const delay = PROBE_DELAYS_MS[Math.min(step++, PROBE_DELAYS_MS.length - 1)];
		timer = setTimeout(async () => {
			await probe();
			if (!signal.aborted) schedule();
		}, delay);
		timer.unref?.();
	};
	schedule();
	signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
}
