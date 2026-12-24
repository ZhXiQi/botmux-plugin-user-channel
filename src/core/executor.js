/**
 * Official Botmux headless session executor for User Channel.
 *
 * Uses `spawn` with argv arrays (no shell interpolation) to invoke:
 *   1. `botmux headless run --bot <botId> --title user-channel --prompt-file <tmp> --json ...`
 *   2. `botmux headless result <headlessId> --trigger-id <triggerId> --json` (polled until done)
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function parseJsonTail(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return null;
  try {
    return JSON.parse(lines.join("\n"));
  } catch {
    try {
      return JSON.parse(lines[lines.length - 1]);
    } catch {
      return null;
    }
  }
}

function defaultSpawnRunner(bin, argv, { env, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(bin, argv, { stdio: ["ignore", "pipe", "pipe"], env });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ status: -1, stdout, stderr: err.message, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code ?? -1, stdout, stderr, timedOut });
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function runHeadlessAgent(
  spec,
  prompt,
  {
    botmuxBin = process.env.BOTMUX_BIN || "botmux",
    env = process.env,
    runner = defaultSpawnRunner,
    pollIntervalMs = 2_000,
    logFn = () => {},
    onFailure = () => {},
  } = {}
) {
  // Report only machine-readable reasons, never raw CLI output or the prompt.
  const fail = (code) => {
    onFailure(code);
    return "";
  };
  const botId = String(spec?.botId || "").trim();
  if (!botId) return fail("agent_missing");

  const timeoutSec = Math.max(30, Math.min(3600, Math.round(Number(spec?.timeoutSeconds || 600))));
  const promptPath = join(tmpdir(), `user-channel-${randomUUID()}.md`);
  await writeFile(promptPath, String(prompt || ""), { mode: 0o600, flag: "wx" });

  try {
    const argv = [
      "headless",
      "run",
      "--bot",
      botId,
      "--title",
      "user-channel",
      "--prompt-file",
      promptPath,
      "--json",
    ];
    if (spec?.workingDir) argv.push("--working-dir", String(spec.workingDir));
    if (spec?.model) argv.push("--model", String(spec.model));
    if (spec?.reasoningEffort) argv.push("--reasoning-effort", String(spec.reasoningEffort));

    const startRes = await runner(botmuxBin, argv, {
      env,
      timeoutMs: Math.min(60, timeoutSec) * 1000,
    });
    if (startRes.timedOut || startRes.status !== 0) {
      logFn("agent_start_failed", {
        botId,
        status: startRes.status,
        timedOut: startRes.timedOut,
      });
      return fail(startRes.timedOut ? "agent_start_timeout" : "agent_start_failed");
    }

    const accepted = parseJsonTail(startRes.stdout) || {};
    const created = accepted.created || {};
    const trigger = accepted.trigger || {};
    const headlessId = String(created.headlessId || "").trim();
    const triggerId = String(trigger.triggerId || "").trim();
    if (!accepted.ok || !headlessId || !triggerId) {
      logFn("agent_accept_invalid", { botId });
      return fail("agent_accept_invalid");
    }

    const deadline = Date.now() + timeoutSec * 1000;
    while (Date.now() < deadline) {
      const remainingMs = Math.max(1000, Math.min(45_000, deadline - Date.now()));
      const pollRes = await runner(
        botmuxBin,
        ["headless", "result", headlessId, "--trigger-id", triggerId, "--json"],
        { env, timeoutMs: remainingMs }
      );
      if (!pollRes.timedOut) {
        const payload = parseJsonTail(pollRes.stdout) || {};
        const state = payload.state;
        if (state === "completed" || state === "failed" || state === "interrupted" || state === "not_found") {
          if (state !== "completed") {
            logFn("agent_turn_terminal", { botId, state });
            return fail(`agent_turn_${state}`);
          }
          const output = payload.output;
          return output && typeof output === "object" ? String(output.content || "") : "";
        }
      }
      if (Date.now() + pollIntervalMs >= deadline) break;
      await sleep(pollIntervalMs);
    }

    logFn("agent_timeout", { botId, timeoutSec });
    return fail("agent_timeout");
  } finally {
    await unlink(promptPath).catch(() => {});
  }
}
