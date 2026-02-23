# pi-subagents

Persistent RPC sub-agent pool extension for pi.

Spawns and manages persistent `pi --mode rpc` child processes with live widget rendering, tool tracking, and usage stats.

## What it provides

- Tool: `spawn_agent` — spawn a persistent sub-agent with its own context window
- Tool: `send_to_agent` — send messages to a running sub-agent and wait for responses
- Tool: `stop_agent` — stop and remove a running sub-agent
- Tool: `list_agents` — list all running sub-agents with status and stats
- Live TUI widget showing agent status, tool activity, and token usage
- Exported RPC primitives (`rpc.ts`) for building custom extensions on top

## Install

### From git

```bash
pi install git:github.com/basnijholt/pi-subagents
```

### From local path

```bash
pi install ~/repos/pi-subagents
```

## Usage

```bash
pi -e ~/repos/pi-subagents
```

The extension registers four tools that the AI can use to spawn and manage sub-agents during a session.

## Configuration

| Env var | Description | Default |
|---------|-------------|---------|
| `SUBAGENT_INACTIVITY_TIMEOUT` | Seconds of silence before timeout | `300` |

## Using RPC primitives in your own extension

```typescript
import {
  spawnRpcAgent,
  rpcPromptAndWait,
  killAgent,
} from "pi-subagents/rpc.js";

const agent = spawnRpcAgent("my-agent", "anthropic/claude-opus-4-6", "high", "You are a helper.", process.cwd());
const response = await rpcPromptAndWait(agent, "Hello!");
await killAgent(agent);
```
