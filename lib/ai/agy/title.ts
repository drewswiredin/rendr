import "server-only";

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AGY_TITLE_MODEL } from "../models";
import { titlePrompt } from "../prompts";
import { agyChildEnv, resolveAgyBinary } from "./stream";

const TITLES_CWD = path.join(process.cwd(), "data", "agy-sessions", "_titles");
const TITLE_AGENT = "rendr-title";

function ensureTitleAgent() {
  const dir = path.join(TITLES_CWD, ".agents", "agents", TITLE_AGENT);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "agent.md"),
    `---
name: ${TITLE_AGENT}
description: One-shot chat title generator
mainAgent: true
subagent: false
tools:
  - read_file
---
${titlePrompt}
`,
    "utf8",
  );
}

// A one-shot, tool-less turn on the Google subscription for the chat title.
export async function generateAgyTitle(firstMessage: string): Promise<string> {
  ensureTitleAgent();
  const prompt = `First message:\n"""\n${firstMessage}\n"""\n\nTitle:`;

  return new Promise<string>((resolve, reject) => {
    const child = spawn(
      /*turbopackIgnore: true*/ resolveAgyBinary(),
      [
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--model",
        AGY_TITLE_MODEL,
        "--agent",
        TITLE_AGENT,
        "--disable-slash-commands",
        "--settings",
        JSON.stringify({
          modelProvider: "",
          permissions: {
            deny: ["command(*)", "write_file(*)", "edit_file(*)", "mcp(*)"],
          },
        }),
      ],
      {
        cwd: TITLES_CWD,
        env: agyChildEnv(),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString("utf8");
    });
    child.once("error", reject);
    child.stdin.on("error", () => {});
    child.stdin.end(
      `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`,
    );

    child.once("close", (code) => {
      for (const line of out.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        try {
          const ev = JSON.parse(trimmed) as {
            event?: string;
            result?: { status?: string; response?: string };
          };
          if (ev.event === "result" && ev.result?.status === "SUCCESS") {
            resolve(ev.result.response ?? "");
            return;
          }
        } catch {
          // ignore non-JSON lines
        }
      }
      if (code && code !== 0) {
        reject(new Error(`agy title exited with code ${code}`));
        return;
      }
      resolve("");
    });
  });
}
