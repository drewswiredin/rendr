// A stdio MCP server with one tool: run a shell command on this machine.
// Local development only — rendr.mcp.json loads it when RENDR_SHELL is set,
// and the Docker image doesn't ship scripts/. Run with Node (types stripped).

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

const DEFAULT_TIMEOUT_S = 60;
const MAX_TIMEOUT_S = 600;
// Per stream; the model gets the tail, which is where errors and results are.
const MAX_OUTPUT = 30_000;

function tail(text: string): string {
  return text.length > MAX_OUTPUT
    ? `…[${text.length - MAX_OUTPUT} chars truncated]\n${text.slice(-MAX_OUTPUT)}`
    : text;
}

function run(command: string, cwd: string, timeoutS: number) {
  return new Promise<{
    stdout: string;
    stderr: string;
    code: number | null;
    timedOut: boolean;
  }>((resolve) => {
    const child = spawn(process.env.SHELL || "/bin/bash", ["-lc", command], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    // Kill the whole process group, not just the shell.
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-(child.pid ?? 0), "SIGKILL");
      } catch {}
    }, timeoutS * 1000);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: String(error), code: null, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code, timedOut });
    });
  });
}

serveStdio(() => {
  const server = new McpServer(
    { name: "rendr-shell", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );
  server.registerTool(
    "run",
    {
      description: `Run a command in ${process.env.SHELL || "bash"} (login shell) on the owner's machine and return its exit code, stdout and stderr. No stdin; nothing interactive. Default cwd is the home directory (${homedir()}).`,
      inputSchema: z.object({
        command: z.string().describe("The shell command line to run"),
        cwd: z
          .string()
          .optional()
          .describe("Working directory (absolute, or ~-relative)"),
        timeout: z
          .number()
          .int()
          .min(1)
          .max(MAX_TIMEOUT_S)
          .optional()
          .describe(
            `Seconds before the command is killed (default ${DEFAULT_TIMEOUT_S})`,
          ),
      }),
    },
    async ({ command, cwd, timeout }) => {
      const dir = cwd ? cwd.replace(/^~(?=$|\/)/, homedir()) : homedir();
      const r = await run(command, dir, timeout ?? DEFAULT_TIMEOUT_S);
      const text = [
        r.timedOut
          ? `killed after ${timeout ?? DEFAULT_TIMEOUT_S}s`
          : `exit ${r.code}`,
        r.stdout && `stdout:\n${tail(r.stdout)}`,
        r.stderr && `stderr:\n${tail(r.stderr)}`,
      ]
        .filter(Boolean)
        .join("\n\n");
      return {
        content: [{ type: "text", text }],
        // A non-zero exit is an answer (grep found nothing), not a failure.
        isError: r.timedOut || r.code === null,
      };
    },
  );
  return server;
});
