/**
 * The one "is this model local?" test. Self-hosted = the OpenAI-compatible provider (whatever OPENAI_COMPATIBLE_NAME
 * calls it) or `openai`, pointed at a base URL. Read at call time: an admin can point a provider at a local server, or
 * switch models, while the app runs. The provider gate's per-provider caps, the stage job slots, call timeouts,
 * analyze/transcribe concurrency, score samples, job expiry and the stage estimates all ask this, so they agree.
 */
import { providerOf } from "@reelsaw/shared";
import type { Config } from "../config.js";

export interface SelfHostedDeps {
  config: Pick<Config, "OPENAI_COMPATIBLE_NAME">;
  /** credentials in force now (ProviderSettings, or envCredentials outside the app) */
  providers: { get(provider: string): { baseUrl?: string | undefined } };
}

/** Is `provider` (a model-id prefix) served by a self-hosted server right now? */
export function isSelfHostedProvider(deps: SelfHostedDeps, provider: string): boolean {
  return (provider === deps.config.OPENAI_COMPATIBLE_NAME || provider === "openai") && !!deps.providers.get(provider).baseUrl;
}

/** Is model `id` ("provider:model") served by a self-hosted server right now? Local models are slow and sequential. */
export function isSelfHostedModel(deps: SelfHostedDeps, id: string): boolean {
  return isSelfHostedProvider(deps, providerOf(id));
}
