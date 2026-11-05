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
