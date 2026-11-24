import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { getAppHome } from "./paths.js";
import { protectLocalSecret, unprotectLocalSecret } from "./credentials.js";
import { deflateRawSync, inflateRawSync } from "node:zlib";

export type CompactionMessage = Record<string, unknown>;

const ENVELOPE_PREFIX = "byv-remote-compaction.v1.";
const MAX_ENVELOPE_BYTES = 8 * 1024 * 1024;

export function createCompactionKey(): Buffer {
  return randomBytes(32);
}

export async function loadCompactionKey(): Promise<Buffer> {
  const appHome = getAppHome();
  const keyPath = path.join(appHome, "remote-compaction.key");
  await mkdir(appHome, { recursive: true });
  try {
    const existing = await unprotectLocalSecret(await readFile(keyPath));
    if (existing.length !== 32) throw new Error("Stored remote compaction key has an invalid length.");
    return existing;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const generated = createCompactionKey();
  try {
    await writeFile(keyPath, await protectLocalSecret(generated), { flag: "wx", mode: 0o600 });
    return generated;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const raced = await unprotectLocalSecret(await readFile(keyPath));
    if (raced.length !== 32) throw new Error("Stored remote compaction key has an invalid length.");
    return raced;
  }
}

export function isCompactionTrigger(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) &&
    (value as Record<string, unknown>).type === "compaction_trigger");
}

export function isCompactionItem(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) &&
    (value as Record<string, unknown>).type === "compaction");
}

/**
 * The envelope is intentionally proxy-owned and opaque to Codex. Codex returns
 * encrypted_content to the same proxy on the next request; only this process
 * can decrypt it. It is not represented as an OpenAI-generated encrypted blob.
 */
export function sealCompactionState(messages: CompactionMessage[], key: Buffer): string {
  if (key.length !== 32) throw new Error("Remote compaction key must be 32 bytes.");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const compressed = deflateRawSync(Buffer.from(JSON.stringify({ version: 1, messages }), "utf8"));
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ENVELOPE_PREFIX + Buffer.concat([iv, tag, ciphertext]).toString("base64url");
}

export function openCompactionState(envelope: string, key: Buffer): CompactionMessage[] {
  if (!envelope.startsWith(ENVELOPE_PREFIX)) {
    throw new Error("Compaction item was not created by this local proxy.");
  }
  const encoded = envelope.slice(ENVELOPE_PREFIX.length);
  const packed = Buffer.from(encoded, "base64url");
  if (packed.length < 29 || packed.length > MAX_ENVELOPE_BYTES) {
    throw new Error("Compaction state envelope has an invalid size.");
  }
  const iv = packed.subarray(0, 12);
  const tag = packed.subarray(12, 28);
  const ciphertext = packed.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const parsed: unknown = JSON.parse(inflateRawSync(compressed, { maxOutputLength: 16 * 1024 * 1024 }).toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Compaction state payload is invalid.");
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.messages)) {
    throw new Error("Compaction state payload version is unsupported.");
  }
  return record.messages.filter((item): item is CompactionMessage =>
    Boolean(item && typeof item === "object" && !Array.isArray(item)));
}

export function restoreCompactionInput(input: unknown, key: Buffer): {
  input: unknown;
  restoredMessages: CompactionMessage[];
} {
  if (!Array.isArray(input)) return { input, restoredMessages: [] };
  const restoredMessages: CompactionMessage[] = [];
  const remaining: unknown[] = [];
  for (const item of input) {
    if (isCompactionItem(item)) {
      const record = item as Record<string, unknown>;
      if (typeof record.encrypted_content !== "string") {
        throw new Error("Compaction item is missing encrypted_content.");
      }
      restoredMessages.push(...openCompactionState(record.encrypted_content, key));
    } else {
      remaining.push(item);
    }
  }
  return { input: remaining, restoredMessages };
}

export function hasCompactionTrigger(input: unknown): boolean {
  if (!Array.isArray(input)) return false;
  const triggers = input.filter(isCompactionTrigger);
  if (triggers.length === 0) return false;
  if (triggers.length !== 1 || !isCompactionTrigger(input[input.length - 1])) {
    throw new Error("A single compaction_trigger must be the final Responses input item.");
  }
  return true;
}

export function makeCompactionItem(messages: CompactionMessage[], key: Buffer): CompactionMessage {
  return {
    id: "cmp_" + randomBytes(16).toString("hex"),
    type: "compaction",
    encrypted_content: sealCompactionState(messages, key)
  };
}
