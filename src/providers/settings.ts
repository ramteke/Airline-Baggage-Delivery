import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { db, withTransaction } from "../domain/database.js";

export type ModelProvider = "chatgpt" | "ollama";
export type ModelSettings = {
  provider: ModelProvider;
  chatgptModel: string | null;
  ollamaBaseUrl: string;
  ollamaModel: string;
  hostId: string;
  chatgptClientId: string | null;
};

export function validateOllamaUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "::1"].includes(url.hostname)) throw new Error("Ollama must use a loopback HTTP URL.");
  return url.toString().replace(/\/$/, "");
}

const legacyFilePath = resolve(".data/gatecarry-settings.json");
const settingsKey = "model_settings";
const defaults: ModelSettings = {
  provider: "chatgpt",
  chatgptModel: null,
  ollamaBaseUrl: "http://127.0.0.1:11434/v1",
  ollamaModel: "qwen3:1.7b",
  hostId: `urn:uuid:${randomUUID()}`,
  chatgptClientId: null
};

export async function readModelSettings(): Promise<ModelSettings> {
  const stored = db.prepare("SELECT value_json FROM app_settings WHERE setting_key = ?").get(settingsKey) as { value_json: string } | undefined;
  if (stored) return { ...defaults, ...(JSON.parse(stored.value_json) as Partial<ModelSettings>) };
  const legacy = existsSync(legacyFilePath) ? JSON.parse(readFileSync(legacyFilePath, "utf8")) as Partial<ModelSettings> : {};
  const settings = { ...defaults, ...legacy };
  await writeModelSettings(settings);
  return settings;
}

export async function writeModelSettings(settings: ModelSettings): Promise<void> {
  if (settings.provider !== "chatgpt" && settings.provider !== "ollama") throw new Error("Unknown model provider.");
  if (!settings.ollamaModel.trim()) throw new Error("Enter an Ollama model name.");
  settings.ollamaBaseUrl = validateOllamaUrl(settings.ollamaBaseUrl);
  withTransaction(() => {
    db.prepare(`INSERT INTO app_settings(setting_key, value_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
      .run(settingsKey, JSON.stringify(settings), new Date().toISOString());
  });
}

export async function updateModelSettings(patch: Partial<ModelSettings>): Promise<ModelSettings> {
  const updated = { ...(await readModelSettings()), ...patch };
  await writeModelSettings(updated);
  return updated;
}
