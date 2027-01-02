export type EveMode = 'offline-fallback' | 'cloud' | 'local';
export type EveCloudProvider = 'custom' | 'openrouter' | 'groq' | 'gemini' | null;

export interface EveRuntimeConfig {
  mode: EveMode;
  provider: EveCloudProvider;
  apiKey: string | undefined;
  modelUrl: string;
  defaultModel: string;
  offlineExplicit: boolean;
  allowUnreachableFallback: boolean;
}

export const DEFAULT_LOCAL_URL: string;
export const DEFAULT_LOCAL_MODEL: string;

export function resolveRuntimeConfig(env?: Record<string, string | undefined>): EveRuntimeConfig;
export function extractUserText(rawMessage: unknown): string;
export function detectLanguage(rawMessage: unknown, acceptLanguage?: string): 'es' | 'en';
export function offlineFallbackReply(rawMessage: unknown, acceptLanguage?: string): string;
export function parseChatCompletionBody(rawBody: unknown): { userMessage: unknown; stream: boolean; model: string };
export function createSyntheticChatResponse(rawBody: unknown, acceptLanguage?: string): Response;
