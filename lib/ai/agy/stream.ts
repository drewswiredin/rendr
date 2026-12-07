import "server-only";

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { ToolSet, UIMessage, UIMessageChunk } from "ai";
import type { Effort } from "@/lib/ai/models";
import { bridgeUrl, openToolBridge, SERVER_NAME } from "@/lib/ai/tool-bridge";
import type { TurnTokens } from "@/lib/ai/usage";
import { loadMcpConfig, type McpServerConfig } from "@/lib/mcp/config";

// The Google-subscription backend: rendr's agent loop run by the Antigravity
// CLI (`agy`) under the owner's Google AI Pro/Ultra login, so usage draws from
// that plan instead of an API key. Same contract as lib/ai/claude/stream and
// lib/ai/codex/stream — the CLI's stream-json NDJSON events are translated into
// the UI message chunks everything downstream already speaks.
//
// Like Codex, the presentation tools reach `agy` over the in-process HTTP MCP
// bridge (/api/mcp/rendr/<token>). Each chat runs in its own workspace under
// data/agy-sessions/<chatId> holding `.agents/mcp_config.json` (so concurrent
// chats never race on the per-turn bridge token) and a custom agent at
// `.agents/agents/rendr/agent.md` that carries rendr's system prompt and limits
// built-in tools to `read_file` (needed for lazy MCP schemas and user-attached
// images/PDFs).

const SESSIONS_ROOT = path.join(process.cwd(), "data", "agy-sessions");
const AGENT_NAME = "rendr";
const DEFAULT_EFFORT: Effort = "high";

const BACKEND_CONSTRAINTS = `<backend_constraints>
Do not use any coding, filesystem, browser, or shell tools other than the rendr presentation tools and the connected MCP servers described above (use read_file only when inspecting an attached file path or an MCP tool schema). Do not generate raster images: rendr has no channel that can show one, so show what you mean with rendr's own forms or real images found through the research tools.
</backend_constraints>`;

export type AgyStreamParams = {
  chatId: string;
  // Base model slug (e.g. "gemini-4-neon") or a full tiered slug.
  model: string;
  // Reasoning effort; omitted picks Neon's default tier ("high").
  effort?: Effort;
  systemPrompt: string;
  messages: UIMessage[];
  // AI SDK tools, executed in-process behind the MCP bridge.
  tools: ToolSet;
  conversationId: string | null;
  // Reported by interactive pieces on the stage for this turn.
  pieceContext?: string;
  onConversation: (conversationId: string) => Promise<void> | void;
  // Tokens this turn spent, summed across DONE steps (the terminal `result`
  // event's usage is cumulative across the whole conversation).
  onUsage?: (tokens: TurnTokens) => void;
  abortSignal?: AbortSignal;
};

// Locate the `agy` binary. Checking ~/.local/bin directly covers environments
// where Next.js runs without the user's interactive shell PATH.
export function resolveAgyBinary(): string {
  if (process.env.AGY_BIN) {
    return process.env.AGY_BIN;
  }
  const local = path.join(homedir(), ".local", "bin", "agy");
  if (existsSync(local)) {
    return local;
  }
  return "agy";
}

// Antigravity CLI bakes the reasoning tier into the model slug (e.g.
// `gemini-4-neon-xhigh`) and rejects `--effort` alongside a tiered slug.
export function resolveAgyModel(model: string, effort?: Effort): string {
  if (/(?:^|-)(?:low|medium|high|xhigh|max)$/.test(model)) {
    return model;
  }
  return `${model}-${effort ?? DEFAULT_EFFORT}`;
}

// Clean environment for child `agy` processes: bill the Google subscription,
// never a stray Gemini API key or ADC flag in the host environment.
export function agyChildEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GEMINI_API_KEY: "",
    AGY_ADC_AUTH: "",
  };
}

// One line per research server for the system prompt.
export function researchServerLines(): string[] {
  return loadMcpConfig().map(
    (c) =>
      `- ${c.name}${c.description ? ` — ${c.description}` : ""}: tools from the "${c.name}" MCP server`,
  );
}

// MCP tools are reported either eagerly as `mcp_<server>_<tool>` or lazily via
// `call_mcp_tool` ({ ServerName, ToolName, Arguments }). The UI knows them as
// `<tool>` (presentation tools) or `<server>_<tool>` (research servers).
export function uiToolName(server: string, tool: string): string {
  return server === SERVER_NAME
    ? tool
    : `${server}_${tool}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 128);
}

function chatWorkspaceDir(chatId: string): string {
  const safe = chatId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120) || "chat";
  return path.join(SESSIONS_ROOT, safe);
}

function buildMcpConfig(
  token: string,
  tools: ToolSet,
  research: McpServerConfig[],
): Record<string, unknown> {
  const eagerTools = Object.fromEntries(
    Object.keys(tools).map((name) => [name, { eager: true }]),
  );
  const mcpServers: Record<string, unknown> = {
    [SERVER_NAME]: {
      serverUrl: bridgeUrl(token),
      tools: eagerTools,
    },
  };
  for (const c of research) {
    mcpServers[c.name] =
      c.kind === "stdio"
        ? {
            command: c.command,
            args: c.args ?? [],
            ...(c.env ? { env: c.env } : {}),
            ...(c.cwd ? { cwd: c.cwd } : {}),
          }
        : {
            serverUrl: c.url,
            ...(c.headers ? { headers: c.headers } : {}),
          };
  }
  return { mcpServers };
}

function writeWorkspaceConfig({
  chatDir,
  systemPrompt,
  token,
  tools,
  research,
}: {
  chatDir: string;
  systemPrompt: string;
  token: string;
  tools: ToolSet;
  research: McpServerConfig[];
}) {
  const agentsDir = path.join(chatDir, ".agents", "agents", AGENT_NAME);
  mkdirSync(agentsDir, { recursive: true });

  const agentMd = `---
name: ${AGENT_NAME}
description: rendr generative UI assistant
mainAgent: true
subagent: false
tools:
  - read_file
---
${systemPrompt}

${BACKEND_CONSTRAINTS}
`;
  writeFileSync(path.join(agentsDir, "agent.md"), agentMd, "utf8");
  writeFileSync(
    path.join(chatDir, ".agents", "mcp_config.json"),
    JSON.stringify(buildMcpConfig(token, tools, research), null, 2),
    "utf8",
  );
}

function textOf(message: UIMessage): string {
  return message.parts
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

const READABLE_FILE_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

// The user turn: prior turns as a transcript when starting fresh, the piece
// state for this turn, attachments (images/PDFs written to the chat dir for
// read_file; text inlined), and the message text.
function buildPrompt(
  params: AgyStreamParams,
  { fresh, chatDir }: { fresh: boolean; chatDir: string },
): string {
  const { messages, pieceContext } = params;
  const last = messages[messages.length - 1];
  const sections: string[] = [];

  if (fresh && messages.length > 1) {
    const transcript = messages
      .slice(0, -1)
      .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${textOf(m)}`)
      .join("\n\n");
    sections.push(
      `<conversation_so_far>\n${transcript}\n</conversation_so_far>`,
    );
  }
  if (pieceContext) {
    sections.push(
      `<stage_state>\nCurrent state of interactive pieces on the stage (reported by the pieces themselves; use it when the user refers to what they did):\n${pieceContext}\n</stage_state>`,
    );
  }

  for (const part of last.parts) {
    if (part.type !== "file") {
      continue;
    }
    const m = /^data:([^;]+);base64,([\s\S]+)$/.exec(part.url);
    if (!m) {
      sections.push(`[attachment: ${part.filename ?? part.mediaType}]`);
    } else if (READABLE_FILE_TYPES[m[1]]) {
      const attachDir = path.join(chatDir, "attachments");
      mkdirSync(attachDir, { recursive: true });
      const file = path.join(
        attachDir,
        `${crypto.randomUUID()}.${READABLE_FILE_TYPES[m[1]]}`,
      );
      writeFileSync(file, Buffer.from(m[2], "base64"));
      sections.push(
        `[attached ${part.filename ?? m[1]} saved at ${file} — inspect it with read_file]`,
      );
    } else {
      sections.push(
        `[attachment ${part.filename ?? ""}]\n${Buffer.from(m[2], "base64").toString("utf8").slice(0, 100_000)}`,
      );
    }
  }

  const body = textOf(last);
  if (body) {
    sections.push(body);
  }
  return sections.join("\n\n") || "(empty message)";
}

type AgyUsage = {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
};

type AgyToolInfo = {
  name?: string;
  parameters?: unknown;
  output?: unknown;
  error?: { type?: string; message?: string };
};

type AgyStepUpdate = {
  conversation_id?: string;
  step_index: number;
  state: "ACTIVE" | "DONE" | string;
  step_type: string;
  tool_name?: string;
  text_delta?: string;
  usage?: AgyUsage;
  tool_info?: AgyToolInfo;
};

type AgyResult = {
  conversation_id?: string;
  status: string;
  response?: string;
  error?: string;
  usage?: AgyUsage;
};

type AgyEvent =
  | { event: "init"; conversation_id?: string }
  | { event: "step_update"; step_update: AgyStepUpdate }
  | { event: "result"; result: AgyResult }
  | { event: string };

export function streamAgy(
  params: AgyStreamParams,
): ReadableStream<UIMessageChunk> {
  return new ReadableStream<UIMessageChunk>({
    async start(controller) {
      const emit = (chunk: UIMessageChunk) => controller.enqueue(chunk);
      try {
        emit({ type: "start" });
        let resume = params.conversationId;
        let ok = await run(params, { resume, emit });
        if (!ok && resume) {
          // The saved conversation may be gone (cleared ~/.gemini, other
          // machine): start fresh with the transcript replayed.
          resume = null;
          ok = await run(params, { resume, emit });
        }
        emit({ type: "finish" });
      } catch (error) {
        // A stop is not an error; what streamed so far is the reply.
        if (!params.abortSignal?.aborted) {
          emit({
            type: "error",
            errorText: error instanceof Error ? error.message : String(error),
          });
        }
        emit({ type: "finish" });
      } finally {
        controller.close();
      }
    },
  });
}

const HTTP_PROBE_TIMEOUT_MS = 1500;

// Antigravity CLI waits up to 5 minutes for each configured MCP server to
// connect before starting a turn. Probe remote HTTP research servers with a
// short TCP check so an off-network LAN/VPN server (e.g. a homelab
// whiteboard) is skipped for this turn instead of stalling every reply.
function isHttpReachable(rawUrl: string): Promise<boolean> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      resolve(false);
      return;
    }
    const port = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === "https:"
        ? 443
        : 80;
    const socket = net.createConnection({ host: parsed.hostname, port });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(HTTP_PROBE_TIMEOUT_MS);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function reachableResearchServers(): Promise<McpServerConfig[]> {
  const all = loadMcpConfig();
  const checked = await Promise.all(
    all.map(async (server) => {
      if (server.kind !== "http") {
        return server;
      }
      if (await isHttpReachable(server.url)) {
        return server;
      }
      console.warn(
        `[agy] skipping unreachable MCP server "${server.name}" (${server.url})`,
      );
      return null;
    }),
  );
  return checked.filter((s): s is McpServerConfig => s !== null);
}

// One `agy` turn. Returns false when a resume was rejected before any output
// was produced (so the caller can retry fresh).
async function run(
  params: AgyStreamParams,
  {
    resume,
    emit,
  }: { resume: string | null; emit: (c: UIMessageChunk) => void },
): Promise<boolean> {
  const chatDir = chatWorkspaceDir(params.chatId);
  const research = await reachableResearchServers();
  const knownServers = [SERVER_NAME, ...research.map((c) => c.name)].sort(
    (a, b) => b.length - a.length,
  );
  const bridge = openToolBridge(params.tools);

  writeWorkspaceConfig({
    chatDir,
    systemPrompt: params.systemPrompt,
    token: bridge.token,
    tools: params.tools,
    research,
  });

  // Session-only settings: never bill an API key, pre-approve only rendr's
  // bridge, configured research servers, lazy MCP schema reads, and this
  // chat's attachments, and deny workspace mutations/shell commands.
  const mcpSchemaDir = path.join(
    homedir(),
    ".gemini",
    "antigravity-cli",
    "mcp",
  );
  const sessionSettings = {
    modelProvider: "",
    permissions: {
      allow: [
        `mcp(${SERVER_NAME}/*)`,
        ...research.map((c) => `mcp(${c.name}/*)`),
        `read_file(${mcpSchemaDir})`,
        `read_file(${chatDir})`,
      ],
      deny: ["command(*)", "write_file(*)", "edit_file(*)"],
    },
  };

  const args = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--model",
    resolveAgyModel(params.model, params.effort),
    "--agent",
    AGENT_NAME,
    "--disable-slash-commands",
    "--settings",
    JSON.stringify(sessionSettings),
  ];
  if (resume) {
    args.push("--conversation", resume);
  }

  const prompt = buildPrompt(params, { fresh: !resume, chatDir });
  const child = spawn(/*turbopackIgnore: true*/ resolveAgyBinary(), args, {
    cwd: chatDir,
    env: agyChildEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderrBuf = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString("utf8");
    if (stderrBuf.length > 8000) {
      stderrBuf = stderrBuf.slice(-8000);
    }
  });

  const onAbort = () => {
    child.kill("SIGINT");
    setTimeout(() => {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
      }
    }, 1500).unref();
  };
  if (params.abortSignal?.aborted) {
    onAbort();
  } else {
    params.abortSignal?.addEventListener("abort", onAbort, { once: true });
  }

  // Send the single turn over stdin (no OS argument-length limit on long
  // transcripts or inlined attachments) and close stdin so the CLI exits
  // cleanly once the turn finishes.
  child.stdin.on("error", () => {
    // Process may exit before consuming stdin (e.g. invalid flag/auth error).
  });
  child.stdin.end(
    `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`,
  );

  const textIds = new Map<number, string>();
  const calls = new Map<
    number,
    {
      callId: string;
      server: string;
      tool: string;
      uiName: string;
      input: unknown;
    }
  >();
  const countedSteps = new Set<number>();
  const turnUsage: TurnTokens = {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
  };
  let hasStepUsage = false;
  let produced = false;
  let stepOpen = false;
  let finished: boolean | undefined;

  const ensureStep = () => {
    if (!stepOpen) {
      emit({ type: "start-step" });
      stepOpen = true;
    }
  };
  const closeOpenText = () => {
    for (const id of textIds.values()) {
      emit({ type: "text-end", id });
    }
    textIds.clear();
  };
  const endStep = () => {
    closeOpenText();
    if (stepOpen) {
      emit({ type: "finish-step" });
      stepOpen = false;
    }
  };

  const isResumeRejection = (detail: string) =>
    resume !== null &&
    !produced &&
    /conversation|session|resume|not found/i.test(detail);

  const spawnError = new Promise<never>((_, reject) => {
    child.once("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        reject(
          new Error(
            "Antigravity CLI (`agy`) not found. Install it with `curl -fsSL https://antigravity.google/cli/install.sh | bash` and sign in with `agy`.",
          ),
        );
      } else {
        reject(err);
      }
    });
  });

  const exited = new Promise<number | null>((resolve) => {
    child.once("close", (code) => resolve(code));
  });

  try {
    const rl = createInterface({
      input: child.stdout,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    const readLoop = (async () => {
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        if (process.env.RENDR_DEBUG_AGY === "1") {
          appendFileSync("data/agy-events.log", `${trimmed}\n`);
        }
        let ev: AgyEvent;
        try {
          ev = JSON.parse(trimmed) as AgyEvent;
        } catch {
          continue;
        }
        const outcome = handle(ev);
        if (outcome !== undefined) {
          finished = outcome;
          break;
        }
      }
    })();

    await Promise.race([readLoop, spawnError]);
    const code = await Promise.race([exited, spawnError]);

    if (finished !== undefined) {
      return finished;
    }
    endStep();
    if (params.abortSignal?.aborted) {
      return true;
    }
    if (code && code !== 0) {
      const detail =
        stderrBuf.trim().split("\n").at(-1) || `agy exited with code ${code}`;
      if (isResumeRejection(detail)) {
        return false;
      }
      throw new Error(detail);
    }
    return true;
  } finally {
    params.abortSignal?.removeEventListener("abort", onAbort);
    bridge.close();
  }

  function handle(ev: AgyEvent): boolean | undefined {
    if (ev.event === "init" && "conversation_id" in ev && ev.conversation_id) {
      if (ev.conversation_id !== resume) {
        void params.onConversation(ev.conversation_id);
      }
      return undefined;
    }

    if (ev.event === "step_update" && "step_update" in ev) {
      const step = ev.step_update;
      // Record per-step token usage once per completed step. In `agy`,
      // `input_tokens` excludes `cache_read_tokens` (like Claude), while
      // `thinking_tokens` is already inside `output_tokens`.
      if (
        step.state === "DONE" &&
        step.usage &&
        !countedSteps.has(step.step_index)
      ) {
        countedSteps.add(step.step_index);
        const cacheRead = step.usage.cache_read_tokens ?? 0;
        turnUsage.inputTokens += (step.usage.input_tokens ?? 0) + cacheRead;
        turnUsage.outputTokens += step.usage.output_tokens ?? 0;
        turnUsage.reasoningTokens =
          (turnUsage.reasoningTokens ?? 0) + (step.usage.thinking_tokens ?? 0);
        turnUsage.cacheReadTokens =
          (turnUsage.cacheReadTokens ?? 0) + cacheRead;
        hasStepUsage = true;
      }

      if (step.step_type === "agent_response") {
        if (step.text_delta) {
          ensureStep();
          let id = textIds.get(step.step_index);
          if (!id) {
            id = crypto.randomUUID();
            textIds.set(step.step_index, id);
            emit({ type: "text-start", id });
          }
          produced = true;
          emit({ type: "text-delta", id, delta: step.text_delta });
        }
        if (step.state === "DONE") {
          const id = textIds.get(step.step_index);
          if (id) {
            emit({ type: "text-end", id });
            textIds.delete(step.step_index);
          }
        }
        return undefined;
      }

      if (step.step_type === "tool") {
        handleToolStep(step);
        return undefined;
      }
      return undefined;
    }

    if (ev.event === "result" && "result" in ev) {
      const res = ev.result;
      if (res.conversation_id && res.conversation_id !== resume) {
        void params.onConversation(res.conversation_id);
      }
      if (res.status === "SUCCESS") {
        if (!produced && res.response) {
          ensureStep();
          const id = crypto.randomUUID();
          produced = true;
          emit({ type: "text-start", id });
          emit({ type: "text-delta", id, delta: res.response });
          emit({ type: "text-end", id });
        }
        endStep();
        if (hasStepUsage) {
          params.onUsage?.(turnUsage);
        } else if (!resume && res.usage) {
          const cacheRead = res.usage.cache_read_tokens ?? 0;
          params.onUsage?.({
            inputTokens: (res.usage.input_tokens ?? 0) + cacheRead,
            outputTokens: res.usage.output_tokens ?? 0,
            reasoningTokens: res.usage.thinking_tokens ?? 0,
            cacheReadTokens: cacheRead,
          });
        }
        return true;
      }

      endStep();
      if (
        params.abortSignal?.aborted &&
        (res.status === "CANCELED" || res.status === "INTERRUPTED")
      ) {
        return true;
      }
      const detail = res.error || `Antigravity CLI finished with ${res.status}`;
      if (isResumeRejection(detail)) {
        return false;
      }
      throw new Error(detail);
    }

    return undefined;
  }

  function resolveMcpCall(
    step: AgyStepUpdate,
  ): { server: string; tool: string; input: unknown } | null {
    const rawName = step.tool_name ?? step.tool_info?.name ?? "";
    const paramsObj =
      step.tool_info?.parameters &&
      typeof step.tool_info.parameters === "object"
        ? (step.tool_info.parameters as Record<string, unknown>)
        : undefined;

    if (rawName === "call_mcp_tool" && paramsObj) {
      const server = String(paramsObj.ServerName ?? "");
      const tool = String(paramsObj.ToolName ?? "");
      if (server && tool) {
        return { server, tool, input: normalizeArgs(paramsObj.Arguments) };
      }
      return null;
    }

    if (rawName.startsWith("mcp_")) {
      for (const srv of knownServers) {
        const prefix = `mcp_${srv}_`;
        if (rawName.startsWith(prefix)) {
          return {
            server: srv,
            tool: rawName.slice(prefix.length),
            input: normalizeArgs(step.tool_info?.parameters),
          };
        }
      }
      const m = /^mcp_([^_]+)_(.+)$/.exec(rawName);
      if (m) {
        return {
          server: m[1],
          tool: m[2],
          input: normalizeArgs(step.tool_info?.parameters),
        };
      }
    }

    // Internal tool (e.g. read_file for an MCP schema or attachment): keep it
    // out of the chat UI.
    return null;
  }

  function handleToolStep(step: AgyStepUpdate) {
    let call = calls.get(step.step_index);
    if (!call) {
      const resolved = resolveMcpCall(step);
      if (!resolved) {
        return;
      }
      ensureStep();
      produced = true;
      const callId = crypto.randomUUID();
      const uiName = uiToolName(resolved.server, resolved.tool);
      call = {
        callId,
        server: resolved.server,
        tool: resolved.tool,
        uiName,
        input: resolved.input,
      };
      calls.set(step.step_index, call);
      emit({ type: "tool-input-start", toolCallId: callId, toolName: uiName });
      emit({
        type: "tool-input-available",
        toolCallId: callId,
        toolName: uiName,
        input: resolved.input,
      });
    }

    if (step.state !== "DONE") {
      return;
    }

    if (step.tool_info?.error) {
      emit({
        type: "tool-output-error",
        toolCallId: call.callId,
        errorText: step.tool_info.error.message ?? "tool error",
      });
      return;
    }

    const stashed =
      call.server === SERVER_NAME
        ? bridge.takeStashed(call.tool, call.input)
        : undefined;
    const rawOut = step.tool_info?.output;
    const output =
      stashed !== undefined
        ? stashed
        : {
            content:
              typeof rawOut === "string"
                ? [{ type: "text", text: rawOut }]
                : Array.isArray(rawOut)
                  ? rawOut
                  : [],
            isError: false,
          };
    emit({ type: "tool-output-available", toolCallId: call.callId, output });
  }
}

function normalizeArgs(args: unknown): unknown {
  if (typeof args !== "string") {
    return args ?? {};
  }
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}
