// The environment the stack-free tests run in: the host's without model-provider credentials. A developer's shell
// often exports ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN or a provider key for their own tools; the provider
// packages read those at call time, so a test that builds a real provider would send requests to that endpoint with
// that token, or fail on what it points at, instead of behaving the same as in CI.
const PROVIDER_VAR =
  /^(ANTHROPIC|OPENAI|OPENAI_COMPATIBLE|GOOGLE_GENERATIVE_AI|GOOGLE_VERTEX|GROQ|DEEPGRAM|ASSEMBLYAI|AI_GATEWAY|OPENCODE|LANGFUSE)_|^VERCEL_OIDC_TOKEN$/;

/** @param {Record<string, string | undefined>} env @returns {{ env: Record<string, string | undefined>, removed: string[] }} */
export function testEnv(env) {
  const removed = Object.keys(env)
    .filter((k) => PROVIDER_VAR.test(k))
    .sort();
  const out = { ...env };
  for (const k of removed) delete out[k];
  return { env: out, removed };
}
