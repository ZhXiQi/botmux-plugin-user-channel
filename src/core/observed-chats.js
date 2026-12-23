/**
 * Privacy-preserving bounded store of recently observed conversation metadata.
 *
 * Helps users discover numeric Feishu/Lark chat IDs for rule allowlists without
 * inspecting browser DevTools. Never persists message text or sender secrets;
 * stores only `{ chatId, chatType?, lastSeenAt, messageCount, hasOwnerMessage }` in a
 * `0600` JSON file capped at `maxEntries`.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const CHAT_TYPES = new Set(["p2p", "group", "topic_group"]);

export class ObservedChatsStore {
  constructor(filePath, { maxEntries = 100, flushDelayMs = 3_000 } = {}) {
    this.filePath = filePath;
    this.maxEntries = Math.max(1, Number(maxEntries) || 100);
    this.flushDelayMs = Math.max(0, Number(flushDelayMs) || 0);
    this._map = new Map();
    this._loaded = false;
    this._dirty = false;
    this._flushTimer = null;
    this._writing = Promise.resolve();
  }

  async load() {
    if (this._loaded) return;
    this._loaded = true;
    try {
      const parsed = JSON.parse(await readFile(this.filePath, "utf8"));
      const items = Array.isArray(parsed?.chats) ? parsed.chats : [];
      for (const item of items) {
        const chatId = String(item?.chatId || "").trim();
        if (!chatId) continue;
        this._map.set(chatId, {
          chatId,
          lastSeenAt: Number(item.lastSeenAt) || 0,
          messageCount: Math.max(1, Number(item.messageCount) || 1),
          hasOwnerMessage: Boolean(item.hasOwnerMessage),
          ...(CHAT_TYPES.has(item.chatType) ? { chatType: item.chatType } : {}),
        });
      }
      this._prune();
    } catch {
      // Missing or invalid file starts empty.
    }
  }

  record(chatId, { isOwner = false, ts = Date.now(), chatType } = {}) {
    const id = String(chatId || "").trim();
    if (!id) return;
    const prev = this._map.get(id);
    const knownType = CHAT_TYPES.has(chatType) ? chatType : prev?.chatType;
    const next = {
      chatId: id,
      lastSeenAt: Math.max(prev?.lastSeenAt || 0, Number(ts) || Date.now()),
      messageCount: (prev?.messageCount || 0) + 1,
      hasOwnerMessage: Boolean(prev?.hasOwnerMessage || isOwner),
      ...(knownType ? { chatType: knownType } : {}),
    };
    this._map.set(id, next);
    this._prune();
    this._dirty = true;
    this._scheduleFlush();
  }

  _prune() {
    if (this._map.size <= this.maxEntries) return;
    const sorted = this.list(this._map.size);
    this._map.clear();
    for (const entry of sorted.slice(0, this.maxEntries)) {
      this._map.set(entry.chatId, entry);
    }
  }

  list(limit = 50) {
    const max = Math.max(1, Math.min(this.maxEntries, Number(limit) || 50));
    return [...this._map.values()]
      .sort((a, b) => (b.lastSeenAt - a.lastSeenAt) || (b.messageCount - a.messageCount))
      .slice(0, max);
  }

  _scheduleFlush() {
    if (!this.filePath || this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this.flush().catch(() => {});
    }, this.flushDelayMs);
    this._flushTimer.unref?.();
  }

  async flush() {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    if (!this.filePath || !this._dirty) return;
    this._dirty = false;
    const snapshot = {
      updatedAt: new Date().toISOString(),
      chats: this.list(this.maxEntries),
    };
    const writeOp = async () => {
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.filePath}.${randomUUID()}.tmp`;
      await writeFile(tmp, JSON.stringify(snapshot, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      await rename(tmp, this.filePath);
    };
    this._writing = this._writing.then(writeOp, writeOp);
    await this._writing;
  }

  async close() {
    await this.flush().catch(() => {});
  }
}

export async function readObservedChatsFile(filePath, limit = 50) {
  const store = new ObservedChatsStore(filePath);
  await store.load();
  return store.list(limit);
}
