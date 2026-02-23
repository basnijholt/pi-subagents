/**
 * Persistent Sub-Agents — General-purpose RPC sub-agent pool
 *
 * Tools: spawn_agent, send_to_agent, stop_agent, list_agents
 *
 * Usage: pi -e ~/repos/pi-subagents
 */

import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { Text } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";
import { StringEnum } from "@mariozechner/pi-ai";
import {
	type SubAgent,
	type ThinkingLevel,
	spawnRpcAgent,
	rpcPromptAndWait,
	killAgent,
	formatElapsed,
	renderAgentLines,
} from "./rpc.js";

const WIDGET_KEY = "subagents";
const WIDGET_THROTTLE_MS = 250;

interface SpawnDetails {
	error?: boolean;
	name: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

interface SendDetails {
	error?: boolean;
	name: string;
	model?: string;
	inputTokens?: number;
	outputTokens?: number;
	cost?: number;
	thinkingTokens?: number;
	totalPrompts?: number;
	toolCount?: number;
}

interface StopDetails {
	error?: boolean;
	name: string;
}

interface ListDetails {
	count: number;
}

export default function (pi: ExtensionAPI) {
	const agents = new Map<string, SubAgent>();
	let widgetInterval: ReturnType<typeof setInterval> | undefined;
	let lastWidgetUpdate = 0;
	let ctx: ExtensionContext | undefined;

	function renderWidget() {
		if (!ctx) return;
		if (agents.size === 0) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			return;
		}
		const lines = [ctx.ui.theme.fg("accent", "Sub-Agents"), ...renderAgentLines(agents.values(), ctx.ui.theme)];
		ctx.ui.setWidget(WIDGET_KEY, lines);
	}

	function throttledRenderWidget() {
		const now = Date.now();
		if (now - lastWidgetUpdate < WIDGET_THROTTLE_MS) return;
		lastWidgetUpdate = now;
		renderWidget();
	}

	// -- spawn_agent ----------------------------------------------------------

	pi.registerTool<typeof spawnParams, SpawnDetails>({
		name: "spawn_agent",
		label: "Spawn Agent",
		description: [
			"Spawn a persistent sub-agent with its own context window.",
			"The agent stays alive across multiple send_to_agent calls.",
			"Use different models for different perspectives.",
			"The system_prompt is appended to the agent's default system prompt.",
		].join(" "),
		parameters: spawnParams,

		async execute(_toolCallId, params, _signal, _onUpdate, execCtx) {
			const { name, model, system_prompt, thinking } = params;
			ctx = execCtx;

			if (agents.has(name)) {
				return {
					content: [{ type: "text", text: `Agent "${name}" already exists. Stop it first or use a different name.` }],
					details: { error: true, name },
				};
			}

			try {
				const thinkingLevel: ThinkingLevel = thinking || "off";
				const agent = spawnRpcAgent(name, model, thinkingLevel, system_prompt || "", execCtx.cwd);
				await new Promise((r) => setTimeout(r, 1500));

				if (agent.proc.exitCode !== null) {
					throw new Error(`Process exited immediately: ${agent.stderr}`);
				}

				agents.set(name, agent);
				renderWidget();

				const shortModel = model.split("/").pop() || model;
				return {
					content: [{ type: "text", text: `Agent "${name}" spawned (${shortModel}, thinking: ${thinkingLevel}). Use send_to_agent to communicate.` }],
					details: { name, model, thinkingLevel },
				};
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				return {
					content: [{ type: "text", text: `Failed to spawn agent "${name}": ${msg}` }],
					details: { error: true, name },
				};
			}
		},

		renderCall(args, theme) {
			const name = args.name || "?";
			const shortModel = (args.model || "?").split("/").pop() || args.model;
			const thinking = args.thinking && args.thinking !== "off" ? `:${args.thinking}` : "";
			return new Text(
				theme.fg("toolTitle", theme.bold("spawn_agent ")) +
					theme.fg("accent", name) +
					theme.fg("dim", ` ${shortModel}${thinking}`),
				0, 0,
			);
		},

		renderResult(result, _options, theme) {
			const text = result.content[0];
			const msg = text?.type === "text" ? text.text : "";
			const isError = result.details?.error;
			const color = isError ? "error" : "success";
			const icon = isError ? "✗" : "✓";
			return new Text(theme.fg(color, `${icon} ${msg}`), 0, 0);
		},
	});

	// -- send_to_agent --------------------------------------------------------

	pi.registerTool<typeof sendParams, SendDetails>({
		name: "send_to_agent",
		label: "Send to Agent",
		description: [
			"Send a message to a running sub-agent and wait for its response.",
			"The message is added to the agent's existing context, so it remembers",
			"all previous messages. Use this for multi-turn conversations like",
			"reviews, debates, iterative refinement, etc.",
		].join(" "),
		parameters: sendParams,

		async execute(_toolCallId, params, _signal, _onUpdate, execCtx) {
			const { name, message } = params;
			ctx = execCtx;
			const agent = agents.get(name);

			if (!agent) {
				const available = agents.size > 0 ? Array.from(agents.keys()).join(", ") : "none";
				return {
					content: [{ type: "text", text: `Agent "${name}" not found. Available: ${available}` }],
					details: { error: true, name },
				};
			}

			if (!agent.stats.idle) {
				return {
					content: [{ type: "text", text: `Agent "${name}" is busy. Wait for it to finish.` }],
					details: { error: true, name },
				};
			}

			try {
				const response = await rpcPromptAndWait(agent, message, throttledRenderWidget);
				renderWidget();

				const { usage } = agent.stats;
				return {
					content: [{ type: "text", text: response || "(empty response)" }],
					details: {
						name,
						model: agent.model,
						inputTokens: usage.inputTokens,
						outputTokens: usage.outputTokens,
						cost: usage.cost,
						thinkingTokens: agent.stats.thinkingTokens,
						totalPrompts: agent.stats.totalPrompts,
						toolCount: agent.stats.toolCount,
					},
				};
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				renderWidget();
				return {
					content: [{ type: "text", text: `Error from agent "${name}": ${msg}` }],
					details: { error: true, name },
				};
			}
		},

		renderCall(args, theme) {
			const name = args.name || "?";
			const preview = (args.message || "").length > 60
				? (args.message || "").slice(0, 57) + "..."
				: args.message || "";
			return new Text(
				theme.fg("toolTitle", theme.bold("send_to_agent ")) +
					theme.fg("accent", name) +
					theme.fg("dim", ` "${preview}"`),
				0, 0,
			);
		},

		renderResult(result, { expanded }, theme) {
			if (result.details?.error) {
				const text = result.content[0];
				return new Text(theme.fg("error", `✗ ${text?.type === "text" ? text.text : ""}`), 0, 0);
			}

			const d = result.details;
			const text = result.content[0];
			const response = text?.type === "text" ? text.text : "";
			const shortModel = d?.model ? (d.model.split("/").pop() || d.model) : "";
			const parts: string[] = [];
			if (d) {
				if (shortModel) parts.push(shortModel);
				if (d.toolCount) parts.push(`${d.toolCount} tools`);
				if (d.inputTokens != null && d.outputTokens != null) parts.push(`${d.inputTokens + d.outputTokens} tok`);
				if (d.thinkingTokens && d.thinkingTokens > 0) parts.push(`${d.thinkingTokens} think`);
				if (d.cost && d.cost > 0) parts.push(`$${d.cost.toFixed(3)}`);
				if (d.totalPrompts) parts.push(`msgs:${d.totalPrompts}`);
			}
			const stats = parts.join(", ");

			if (expanded) {
				return new Text(
					theme.fg("success", `✓ ${d?.name || ""}`) +
						theme.fg("dim", ` ${stats}`) +
						"\n" + response,
					0, 0,
				);
			}

			const lines = response.split("\n").filter((l: string) => l.trim()).slice(0, 3);
			const preview = lines.join("\n");
			const more = response.split("\n").filter((l: string) => l.trim()).length > 3 ? "\n  ..." : "";
			return new Text(
				theme.fg("success", `✓ ${d?.name || ""}`) +
					theme.fg("dim", ` ${stats}`) +
					"\n" + preview + more,
				0, 0,
			);
		},
	});

	// -- stop_agent -----------------------------------------------------------

	pi.registerTool<typeof stopParams, StopDetails>({
		name: "stop_agent",
		label: "Stop Agent",
		description: "Stop and remove a running sub-agent. Frees its resources.",
		parameters: stopParams,

		async execute(_toolCallId, params, _signal, _onUpdate, execCtx) {
			ctx = execCtx;
			const { name } = params;
			const agent = agents.get(name);

			if (!agent) {
				return {
					content: [{ type: "text", text: `Agent "${name}" not found.` }],
					details: { error: true, name },
				};
			}

			await killAgent(agent);
			agents.delete(name);
			renderWidget();

			return {
				content: [{ type: "text", text: `Agent "${name}" stopped.` }],
				details: { name },
			};
		},

		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("stop_agent ")) + theme.fg("accent", args.name || "?"), 0, 0);
		},

		renderResult(result, _options, theme) {
			const text = result.content[0];
			const msg = text?.type === "text" ? text.text : "";
			return new Text(theme.fg(result.details?.error ? "error" : "success", msg), 0, 0);
		},
	});

	// -- list_agents ----------------------------------------------------------

	pi.registerTool<typeof listParams, ListDetails>({
		name: "list_agents",
		label: "List Agents",
		description: "List all running sub-agents with their status, model, token counts, and message counts.",
		parameters: listParams,

		async execute(_toolCallId, _params, _signal, _onUpdate, _execCtx) {
			if (agents.size === 0) {
				return {
					content: [{ type: "text", text: "No agents running." }],
					details: { count: 0 },
				};
			}

			const lines: string[] = [];
			for (const agent of agents.values()) {
				const alive = formatElapsed(Date.now() - agent.stats.startedAt);
				const status = agent.stats.idle ? "idle" : agent.stats.isThinking ? "thinking" : "writing";
				const shortModel = agent.model.split("/").pop() || agent.model;
				const totalTok = agent.stats.usage.inputTokens + agent.stats.usage.outputTokens;
				lines.push(
					`${agent.name}: ${shortModel} [${status}] alive:${alive}, ` +
					`${agent.stats.toolCount} tools, ${totalTok} tok, ` +
					`${agent.stats.thinkingTokens} think, $${agent.stats.usage.cost.toFixed(3)}, ` +
					`msgs:${agent.stats.totalPrompts}`,
				);
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: agents.size },
			};
		},

		renderCall(_args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("list_agents")), 0, 0);
		},

		renderResult(result, _options, theme) {
			const text = result.content[0];
			return new Text(theme.fg("dim", text?.type === "text" ? text.text : ""), 0, 0);
		},
	});

	// -- Lifecycle ------------------------------------------------------------

	pi.on("session_shutdown", async () => {
		if (widgetInterval) clearInterval(widgetInterval);
		await Promise.all(Array.from(agents.values()).map((a) => killAgent(a).catch(() => {})));
		agents.clear();
	});

	pi.on("session_start", async (_event, startCtx) => {
		ctx = startCtx;
		if (widgetInterval) clearInterval(widgetInterval);
		widgetInterval = setInterval(renderWidget, 2000);
	});
}

// Parameter schemas (hoisted for type inference)
const spawnParams = Type.Object({
	name: Type.String({ description: "Unique name for this agent (e.g. 'reviewer-a', 'debater-b')" }),
	model: Type.String({ description: "Model to use, e.g. 'anthropic/claude-opus-4-6' or 'openai/gpt-5.3-codex'" }),
	system_prompt: Type.Optional(Type.String({ description: "System prompt to append (role, instructions, constraints)" })),
	thinking: Type.Optional(
		StringEnum(["off", "minimal", "low", "medium", "high", "xhigh"] as const, {
			description: "Thinking level. Default: off. xhigh only for OpenAI codex models.",
			default: "off",
		}),
	),
});

const sendParams = Type.Object({
	name: Type.String({ description: "Name of the agent to send to" }),
	message: Type.String({ description: "Message to send" }),
});

const stopParams = Type.Object({
	name: Type.String({ description: "Name of the agent to stop" }),
});

const listParams = Type.Object({});
