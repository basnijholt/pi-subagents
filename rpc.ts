/**
 * RPC sub-agent primitives — shared by subagents extension and pr-review.
 *
 * Spawns persistent `pi --mode rpc` processes, sends prompts, tracks
 * tool/text/thinking/usage events for live widget rendering.
 *
 * Uses inactivity-based timeout (default 5 min of silence) instead of a
 * fixed wall-clock timeout. As long as the agent keeps producing events
 * (thinking, tools, text), it can run indefinitely.
 *
 * Config: SUBAGENT_INACTIVITY_TIMEOUT — seconds of silence before timeout (default: 300)
 */

import { spawn, type ChildProcess } from "node:child_process";
import * as readline from "node:readline";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface AgentUsage {
	inputTokens: number;
	outputTokens: number;
	cost: number;
}

export interface AgentStats {
	usage: AgentUsage;
	thinkingTokens: number;
	totalPrompts: number;
	toolCount: number;
	startedAt: number;
	promptStartedAt: number;
	isThinking: boolean;
	idle: boolean;
	error: string | undefined;
	currentTool: string | undefined;
	currentToolArgs: string | undefined;
	recentOutput: string[];
	recentTools: string[];
}

export interface SubAgent {
	name: string;
	model: string;
	thinkingLevel: ThinkingLevel;
	systemPrompt: string;
	proc: ChildProcess;
	rl: readline.Interface;
	requestId: number;
	pending: Map<string, { resolve: (r: unknown) => void; reject: (e: Error) => void }>;
	eventListeners: Array<(event: RpcEvent) => void>;
	stderr: string;
	stats: AgentStats;
}

/** Parsed RPC event from the sub-agent process. */
export interface RpcEvent {
	type: string;
	[key: string]: unknown;
}

const MAX_RECENT_OUTPUT = 3;
const MAX_RECENT_TOOLS = 3;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Inactivity timeout: how long to wait with zero events before giving up. */
function getInactivityTimeoutMs(): number {
	return (parseInt(process.env.SUBAGENT_INACTIVITY_TIMEOUT || "300", 10) || 300) * 1000;
}

function extractToolArgsPreview(args: Record<string, unknown>): string {
	for (const key of ["path", "command", "query", "name", "message", "url"]) {
		if (typeof args[key] === "string") {
			const val = args[key];
			return val.length > 60 ? val.slice(0, 57) + "..." : val;
		}
	}
	const keys = Object.keys(args);
	if (keys.length === 0) return "";
	const first = args[keys[0]!];
	if (typeof first === "string") {
		return first.length > 60 ? first.slice(0, 57) + "..." : first;
	}
	return "";
}

// ---------------------------------------------------------------------------
// Spawn
// ---------------------------------------------------------------------------

export function spawnRpcAgent(
	name: string,
	model: string,
	thinkingLevel: ThinkingLevel,
	systemPrompt: string,
	cwd: string,
): SubAgent {
	const modelArg = thinkingLevel !== "off" ? `${model}:${thinkingLevel}` : model;
	const args = ["--mode", "rpc", "--no-session", "--model", modelArg];
	if (systemPrompt) {
		args.push("--append-system-prompt", systemPrompt);
	}

	const proc = spawn("pi", args, {
		cwd,
		stdio: ["pipe", "pipe", "pipe"],
		env: { ...process.env },
	});

	const rl = readline.createInterface({ input: proc.stdout!, terminal: false });

	const agent: SubAgent = {
		name,
		model,
		thinkingLevel,
		systemPrompt,
		proc,
		rl,
		requestId: 0,
		pending: new Map(),
		eventListeners: [],
		stderr: "",
		stats: {
			usage: { inputTokens: 0, outputTokens: 0, cost: 0 },
			thinkingTokens: 0,
			totalPrompts: 0,
			toolCount: 0,
			startedAt: Date.now(),
			promptStartedAt: 0,
			isThinking: false,
			idle: true,
			error: undefined,
			currentTool: undefined,
			currentToolArgs: undefined,
			recentOutput: [],
			recentTools: [],
		},
	};

	proc.stderr?.on("data", (data: Buffer) => {
		agent.stderr += data.toString();
	});

	proc.on("exit", (code) => {
		// If the process dies unexpectedly, reject all pending requests
		for (const [id, pending] of agent.pending) {
			pending.reject(new Error(`Agent "${agent.name}" exited with code ${code}`));
			agent.pending.delete(id);
		}
	});

	rl.on("line", (line: string) => {
		let data: RpcEvent;
		try {
			data = JSON.parse(line) as RpcEvent;
		} catch {
			return; // ignore non-JSON
		}

		// Route RPC responses to pending promises
		if (data.type === "response" && typeof data.id === "string" && agent.pending.has(data.id)) {
			const p = agent.pending.get(data.id)!;
			agent.pending.delete(data.id);
			p.resolve(data);
			return;
		}

		// Broadcast to all event listeners
		for (const listener of agent.eventListeners) {
			listener(data);
		}
	});

	return agent;
}

// ---------------------------------------------------------------------------
// RPC send
// ---------------------------------------------------------------------------

function rpcSend(agent: SubAgent, command: Record<string, unknown>): Promise<unknown> {
	const id = `req_${++agent.requestId}`;
	const full = { ...command, id };
	const inactivityMs = getInactivityTimeoutMs();

	return new Promise((resolve, reject) => {
		if (agent.proc.exitCode !== null) {
			reject(new Error(`Agent "${agent.name}" is not running (exit code ${agent.proc.exitCode})`));
			return;
		}

		const timer = setTimeout(() => {
			agent.pending.delete(id);
			reject(new Error(`Inactivity timeout on ${command.type as string} for agent "${agent.name}" (no response in ${inactivityMs / 1000}s)`));
		}, inactivityMs);

		agent.pending.set(id, {
			resolve: (r) => { clearTimeout(timer); resolve(r); },
			reject: (e) => { clearTimeout(timer); reject(e); },
		});

		agent.proc.stdin!.write(JSON.stringify(full) + "\n");
	});
}

// ---------------------------------------------------------------------------
// Prompt and wait for full response
// ---------------------------------------------------------------------------

export function rpcPromptAndWait(
	agent: SubAgent,
	message: string,
	onProgress?: () => void,
): Promise<string> {
	const inactivityMs = getInactivityTimeoutMs();

	// Reset per-prompt state
	agent.stats.idle = false;
	agent.stats.isThinking = false;
	agent.stats.error = undefined;
	agent.stats.currentTool = undefined;
	agent.stats.currentToolArgs = undefined;
	agent.stats.recentOutput = [];
	agent.stats.recentTools = [];
	agent.stats.promptStartedAt = Date.now();
	agent.stats.totalPrompts++;

	return new Promise<string>((resolve, reject) => {
		let text = "";
		let done = false;

		// Inactivity timer — resets on every event from the agent.
		// No upper bound on total runtime; only fires when the agent
		// goes silent for too long (default 5 minutes).
		let inactivityTimer = setTimeout(onInactivityTimeout, inactivityMs);

		function resetInactivityTimer() {
			clearTimeout(inactivityTimer);
			if (!done) {
				inactivityTimer = setTimeout(onInactivityTimeout, inactivityMs);
			}
		}

		function onInactivityTimeout() {
			if (done) return;
			const elapsed = Math.round((Date.now() - agent.stats.promptStartedAt) / 1000);
			finish();
			reject(new Error(
				`Agent "${agent.name}" inactive for ${inactivityMs / 1000}s ` +
				`(total elapsed: ${elapsed}s). No events received — agent may be stuck.`,
			));
		}

		function finish() {
			if (done) return;
			done = true;
			clearTimeout(inactivityTimer);
			agent.stats.idle = true;
			agent.stats.isThinking = false;
			agent.stats.currentTool = undefined;
			agent.stats.currentToolArgs = undefined;
			unsub();
			onProgress?.();
		}

		const handler = (event: RpcEvent) => {
			if (done) return;
			resetInactivityTimer();

			switch (event.type) {
				// --- Tool lifecycle ---
				case "tool_execution_start": {
					agent.stats.toolCount++;
					agent.stats.currentTool = event.toolName as string | undefined;
					agent.stats.currentToolArgs = extractToolArgsPreview(
						(event.args || {}) as Record<string, unknown>,
					);
					agent.stats.isThinking = false;
					onProgress?.();
					break;
				}
				case "tool_execution_end": {
					const toolName = (event.toolName as string) || agent.stats.currentTool || "?";
					const argsPreview = agent.stats.currentToolArgs || "";
					const summary = argsPreview ? `${toolName}: ${argsPreview}` : toolName;
					agent.stats.recentTools.unshift(summary);
					if (agent.stats.recentTools.length > MAX_RECENT_TOOLS) {
						agent.stats.recentTools.pop();
					}
					agent.stats.currentTool = undefined;
					agent.stats.currentToolArgs = undefined;
					onProgress?.();
					break;
				}

				// --- Message streaming ---
				case "message_update": {
					const delta = (event as Record<string, Record<string, unknown>>).assistantMessageEvent;
					if (!delta) break;

					if (delta.type === "text_delta") {
						text += delta.delta as string;
						agent.stats.isThinking = false;
						const allLines = text.split("\n").filter((l: string) => l.trim());
						agent.stats.recentOutput = allLines.slice(-MAX_RECENT_OUTPUT);
					} else if (delta.type === "thinking_delta") {
						agent.stats.thinkingTokens++;
						agent.stats.isThinking = true;
					} else if (delta.type === "thinking_end") {
						agent.stats.isThinking = false;
					} else if (delta.type === "error") {
						const reason = (delta.reason as string) || "unknown";
						const errorMsg = (delta.message as string) || reason;
						agent.stats.error = errorMsg;
					}
					onProgress?.();
					break;
				}

				// --- Message complete (has usage) ---
				case "message_end": {
					const msg = event.message as Record<string, unknown> | undefined;
					if (msg) {
						const usage = msg.usage as Record<string, unknown> | undefined;
						if (usage) {
							agent.stats.usage.inputTokens += (usage.input as number) || 0;
							agent.stats.usage.outputTokens += (usage.output as number) || 0;
							const cost = usage.cost as Record<string, unknown> | undefined;
							if (cost) {
								agent.stats.usage.cost += (cost.total as number) || 0;
							}
						}
						if (msg.errorMessage) {
							agent.stats.error = msg.errorMessage as string;
						}
					}
					onProgress?.();
					break;
				}

				// --- Retry events ---
				case "auto_retry_start": {
					const attempt = event.attempt as number;
					const maxAttempts = event.maxAttempts as number;
					agent.stats.error = `retrying (${attempt}/${maxAttempts})`;
					onProgress?.();
					break;
				}
				case "auto_retry_end": {
					if (event.success) {
						agent.stats.error = undefined;
					} else {
						agent.stats.error = (event.finalError as string) || "max retries exceeded";
					}
					onProgress?.();
					break;
				}

				// --- Agent done ---
				case "agent_end": {
					finish();
					resolve(text);
					break;
				}
			}
		};

		agent.eventListeners.push(handler);
		const unsub = () => {
			const idx = agent.eventListeners.indexOf(handler);
			if (idx !== -1) agent.eventListeners.splice(idx, 1);
		};

		// Send the prompt — if send fails, reject immediately
		rpcSend(agent, { type: "prompt", message }).catch((err: Error) => {
			finish();
			reject(err);
		});
	});
}

// ---------------------------------------------------------------------------
// Kill
// ---------------------------------------------------------------------------

export async function killAgent(agent: SubAgent): Promise<void> {
	agent.rl.close();
	agent.proc.kill("SIGTERM");
	await new Promise<void>((resolve) => {
		const t = setTimeout(() => {
			agent.proc.kill("SIGKILL");
			resolve();
		}, 3000);
		agent.proc.on("exit", () => {
			clearTimeout(t);
			resolve();
		});
	});
}

// ---------------------------------------------------------------------------
// Widget rendering
// ---------------------------------------------------------------------------

export function formatElapsed(ms: number): string {
	const s = Math.floor(ms / 1000);
	if (s < 60) return `${s}s`;
	return `${Math.floor(s / 60)}m${s % 60}s`;
}

export function truncLine(text: string, maxLen: number): string {
	if (text.length <= maxLen) return text;
	return text.slice(0, maxLen - 1) + "…";
}

export interface WidgetTheme {
	fg: (color: string, text: string) => string;
	bold: (text: string) => string;
}

export function renderAgentLines(agents: Iterable<SubAgent>, theme: WidgetTheme): string[] {
	const lines: string[] = [];

	for (const agent of agents) {
		const shortModel = agent.model.split("/").pop() || agent.model;
		const elapsed = agent.stats.idle
			? formatElapsed(Date.now() - agent.stats.startedAt)
			: formatElapsed(Date.now() - (agent.stats.promptStartedAt || agent.stats.startedAt));

		// Status icon
		const statusIcon = agent.stats.error
			? theme.fg("error", "✗")
			: agent.stats.idle
				? theme.fg("dim", "○")
				: agent.stats.isThinking
					? theme.fg("warning", "●")
					: theme.fg("success", "●");
		const status = agent.stats.error
			? "error"
			: agent.stats.idle
				? "idle"
				: agent.stats.isThinking
					? "thinking"
					: "writing";

		// Stats
		const parts: string[] = [elapsed];
		if (agent.stats.toolCount > 0) parts.push(`${agent.stats.toolCount} tools`);
		const totalTok = agent.stats.usage.inputTokens + agent.stats.usage.outputTokens;
		if (totalTok > 0) parts.push(`${totalTok} tok`);
		if (agent.stats.thinkingTokens > 0) parts.push(`${agent.stats.thinkingTokens} think`);
		if (agent.stats.usage.cost > 0) parts.push(`$${agent.stats.usage.cost.toFixed(3)}`);

		lines.push(
			`${statusIcon} ${theme.bold(agent.name)} ${theme.fg("dim", `(${shortModel})`)} ` +
			`[${status}] ${parts.join(", ")} ` +
			theme.fg("dim", `msgs:${agent.stats.totalPrompts}`),
		);

		// Error message
		if (agent.stats.error) {
			lines.push(theme.fg("error", `  ${truncLine(agent.stats.error, 76)}`));
		}

		// Live activity (only when not idle)
		if (!agent.stats.idle) {
			if (agent.stats.currentTool) {
				const toolLine = agent.stats.currentToolArgs
					? `${agent.stats.currentTool}: ${agent.stats.currentToolArgs}`
					: agent.stats.currentTool;
				lines.push(theme.fg("warning", `  > ${truncLine(toolLine, 76)}`));
			}
			for (const tool of agent.stats.recentTools) {
				lines.push(theme.fg("dim", `    ${truncLine(tool, 74)}`));
			}
			for (const line of agent.stats.recentOutput) {
				lines.push(theme.fg("dim", `  ${truncLine(line, 76)}`));
			}
		}
	}

	return lines;
}
