export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh";

export interface ProviderProfile {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  reasoningEffort: ReasoningEffort;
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
