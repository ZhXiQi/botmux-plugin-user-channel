/**
 * Durable message deduplication ledger and single-instance lockfile for User Channel.
 *
 * Uses pure Node.js standard library with `0600` atomic file replacement so the plugin
 * runs cleanly across Node >= 22 with zero external dependencies or experimental flags.
 */
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_TTL_SECONDS = 30 * 86400;

export class MessageLedger {
  constructor(
    ledgerPath,
    { maxEntries = DEFAULT_MAX_ENTRIES, ttlSeconds = DEFAULT_TTL_SECONDS, nowFn = () => Date.now() / 1000 } = {}
  ) {
    this.ledgerPath = ledgerPath;
    this.maxEntries = Math.max(100, Number(maxEntries) || DEFAULT_MAX_ENTRIES);
    this.ttlSeconds = Math.max(60, Number(ttlSeconds) || DEFAULT_TTL_SECONDS);
    this.nowFn = nowFn;
    this._entries = null;
    this._writeChain = Promise.resolve();
  }

  async _load() {
    if (this._entries !== null) return this._entries;
    try {
      const parsed = JSON.parse(await readFile(this.ledgerPath, "utf8"));
      const raw = parsed?.handled && typeof parsed.handled === "object" ? parsed.handled : {};
      this._entries = new Map();
      for (const [id, ts] of Object.entries(raw)) {
        const num = Number(ts);
        if (id && Number.isFinite(num)) {
          this._entries.set(id, num);
        }
      }
    } catch {
      this._entries = new Map();
    }
    return this._entries;
  }

  _prune(entries, now) {
    const cutoff = now - this.ttlSeconds;
    for (const [id, ts] of entries.entries()) {
      if (ts < cutoff) entries.delete(id);
    }
    while (entries.size > this.maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
  }

  async _persist() {
    const entries = await this._load();
    const handled = Object.fromEntries(entries.entries());
    await mkdir(dirname(this.ledgerPath), { recursive: true, mode: 0o700 });
    const tmp = `${this.ledgerPath}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify({ schemaVersion: 1, handled }) + "\n", { mode: 0o600, flag: "wx" });
    await rename(tmp, this.ledgerPath);
  }

  async claim(msgId) {
    const id = String(msgId || "").trim();
    if (!id) return false;
    const entries = await this._load();
    if (entries.has(id)) return false;
    const now = this.nowFn();
    entries.set(id, now);
    this._prune(entries, now);
    this._writeChain = this._writeChain.then(() => this._persist()).catch(() => {});
    await this._writeChain;
    return true;
  }

  async size() {
    const entries = await this._load();
    return entries.size;
  }
}

function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export async function acquireInstanceLock(lockPath) {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fh = await open(lockPath, "wx", 0o600);
      await fh.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + "\n", "utf8");
      await fh.close();
      return {
        lockPath,
        async release() {
          try {
            const raw = JSON.parse(await readFile(lockPath, "utf8"));
            if (raw?.pid === process.pid) {
              await unlink(lockPath);
            }
          } catch {
            // Ignore cleanup errors on exit.
          }
        },
      };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      // Check whether the existing lock belongs to a dead process.
      try {
        const existing = JSON.parse(await readFile(lockPath, "utf8"));
        if (existing?.pid && isProcessAlive(existing.pid)) {
          return null;
        }
      } catch {
        // Unreadable lock file: treat as stale on first pass.
      }
      try {
        await unlink(lockPath);
      } catch {
        return null;
      }
    }
  }
  return null;
}
