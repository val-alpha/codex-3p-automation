export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh";
export type UpstreamApi = "responses" | "chat-completions";

export interface ProviderProfile {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  /** Legacy profiles without this field default to the direct Responses API path. */
  upstreamApi?: UpstreamApi;
  /** Context window in tokens; stored with the provider profile and written to Codex root config. */
  modelContextWindow?: number;
  /** Auto-compaction threshold in tokens; Codex may clamp this to 90% of the resolved context window. */
  modelAutoCompactTokenLimit?: number;
  /** Loopback port used only by the Chat Completions compatibility bridge. */
  proxyPort?: number;
  createdAt: string;
}

export interface PersistedState {
  version: 1;
  profile: ProviderProfile;
  originalConfigExists: boolean;
  originalConfigBase64: string | null;
  originalCapturedAt: string;
  appliedConfigSha256: string;
  lastAppliedAt: string;
}

export interface ConnectionTestResult {
  ok: boolean;
  status?: number;
  model: string;
  endpoint: string;
  message: string;
  outputText?: string;
}

export interface CliOptions {
  [key: string]: string | boolean | undefined;
}
