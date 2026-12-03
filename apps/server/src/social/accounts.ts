/**
 * Connected social accounts (docs/SOCIAL.md): which platforms this instance offers, the OAuth connect (state and PKCE
 * kept in social_oauth_states, the callback bound to the signed-in account that started it), tokens sealed at rest
 * and refreshed before they run out, and disconnecting. Settings → Connected accounts, the `post_clip` MCP tool and
 * `reelsaw social` call this.
 */
import { createHash, randomBytes } from "node:crypto";
import { and, asc, eq, gt, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { msg, plural } from "@lingui/core/runtime-macro";
import { SOCIAL_PLATFORM_FACTS, SOCIAL_PLATFORMS, type SocialPlatform } from "@reelsaw/shared";
import { createSecretBox } from "../ai/crypto.js";
import { schema } from "../db/index.js";
import type { SocialAccountRow, SocialAccountStatus } from "../db/schema.js";
import { AppError, t } from "../i18n.js";
import type { Services } from "../services.js";
import type { UnitOfWork } from "../uow.js";
import { ProviderError } from "./providers/http.js";
import { configuredPlatforms, providerFor } from "./providers/index.js";
import type { ConnectedIdentity, ProviderEnv, TokenSet } from "./providers/types.js";

const STATE_TTL_MS = 15 * 60_000;
const newId = () => `sac_${randomBytes(9).toString("base64url")}`;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const b64url = (b: Buffer) => b.toString("base64url");

type Svc = Pick<Services, "config" | "database" | "log" | "tx">;

/**
 * Tokens are sealed with SOCIAL_TOKEN_SECRET, or BETTER_AUTH_SECRET when it is unset. Rotation: set the new secret and
 * list the old one in SOCIAL_TOKEN_SECRET_PREVIOUS; BETTER_AUTH_SECRET is always tried too, so moving off it needs nothing
 * more. Tokens are sealed again with the current secret as they are used (`accessTokenFor`) or by `reelsaw social reseal`.
 */
export function tokenBox(config: Services["config"]) {
  const current = config.SOCIAL_TOKEN_SECRET ?? config.BETTER_AUTH_SECRET;
  const previous = [
    ...config.SOCIAL_TOKEN_SECRET_PREVIOUS.split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    config.BETTER_AUTH_SECRET,
  ];
  return createSecretBox(current, "social-tokens", previous);
}

export function providerEnv(config: Services["config"], platform: SocialPlatform, fetchImpl: typeof fetch = fetch): ProviderEnv {
  const base = (config.SOCIAL_REDIRECT_BASE_URL ?? config.APP_URL).replace(/\/+$/, "");
  return { config, fetch: fetchImpl, redirectUri: `${base}/api/social/callback/${platform}`, now: () => new Date() };
}

/** Every platform, whether this instance offers it (its developer app is configured), and what it accepts. */
export function platformsView(config: Services["config"]) {
  const on = new Set(configuredPlatforms(config));
  return SOCIAL_PLATFORMS.map((p) => ({
    platform: p,
    ...SOCIAL_PLATFORM_FACTS[p],
    available: on.has(p),
    scopes: [...providerFor(p).scopes],
    /** shown to the person registering the developer app */
    redirectUri: providerEnv(config, p).redirectUri,
  }));
}

interface AccountView {
  id: string;
  platform: SocialPlatform;
  name: string;
  handle: string | null;
  status: SocialAccountStatus;
  /** why it needs reconnecting, or a note that it soon will */
  error: string | null;
  scopes: string[];
  expiresAt: Date | null;
  /** the platform's developer app is no longer configured here: the account stays but cannot post */
  available: boolean;
  createdAt: Date;
}

const accountView = (config: Services["config"], a: SocialAccountRow): AccountView => ({
  id: a.id,
  platform: a.platform,
  name: a.name,
  handle: a.handle,
  status: a.status,
  error: a.error,
  scopes: a.scopes,
  expiresAt: a.expiresAt,
  available: providerFor(a.platform).configured(config),
  createdAt: a.createdAt,
});

/** The account's connected accounts (a handful per person: bounded, not paged). */
export async function listAccounts(svc: Svc, userId: string): Promise<AccountView[]> {
  const rows = await svc.database.db.query.socialAccounts.findMany({
    where: eq(schema.socialAccounts.userId, userId),
    orderBy: [asc(schema.socialAccounts.platform), asc(schema.socialAccounts.createdAt)],
    limit: 200,
  });
  return rows.map((r) => accountView(svc.config, r));
}

function notOffered(platform: SocialPlatform): AppError {
  const label = SOCIAL_PLATFORM_FACTS[platform].label;
  return new AppError(
    "BAD_REQUEST",
    msg({
      id: "social.platform_unavailable",
      message: msg`${{ label }} is not set up on this server. The admin adds its developer app (docs/SOCIAL.md) to offer it.`,
    }),
  );
}

/** Only an app path: a callback never sends anyone to another site. */
const safeReturn = (p: string | null | undefined) => (p && /^\/(?![/\\])/.test(p) ? p.slice(0, 500) : null);

/**
 * Start connecting: a state (and PKCE verifier) stored for 15 minutes, and the platform's sign-in URL to open in the
 * browser where this account is signed in to Reelsaw (the callback checks that).
 */
export async function startConnect(svc: Svc, userId: string, platform: SocialPlatform, returnTo?: string | null): Promise<{ url: string; expiresAt: Date }> {
  const provider = providerFor(platform);
  if (!provider.configured(svc.config)) throw notOffered(platform);
  const state = b64url(randomBytes(32));
  const verifier = provider.pkce ? b64url(randomBytes(48)) : null;
  const challenge = verifier ? b64url(createHash("sha256").update(verifier).digest()) : null;
  const expiresAt = new Date(Date.now() + STATE_TTL_MS);
  await svc.database.db.insert(schema.socialOauthStates).values({
    stateHash: sha256(state),
    userId,
    platform,
    verifierSealed: verifier ? tokenBox(svc.config).encrypt(verifier) : null,
    returnTo: safeReturn(returnTo),
    expiresAt,
  });
  svc.log.child({ module: "social" }).info({ userId, platform }, "social connect started");
  return { url: provider.authorizeUrl(providerEnv(svc.config, platform), { state, codeChallenge: challenge }), expiresAt };
}

type ConnectResult =
  | { ok: true; platform: SocialPlatform; accounts: AccountView[]; returnTo: string | null }
  | { ok: false; platform: SocialPlatform; message: string; returnTo: string | null };

/**
 * The callback: the state is consumed (once, unexpired, for this platform), it must belong to the signed-in account
 * (so nobody can attach their social account to someone else's Reelsaw by sending them a link), the code is exchanged,
 * and each account the person allowed is stored or has its tokens replaced.
 */
export async function finishConnect(
  svc: Svc,
  sessionUserId: string | null,
  platform: SocialPlatform,
  q: { code?: string | undefined; state?: string | undefined; error?: string | undefined; errorDescription?: string | undefined },
  fetchImpl: typeof fetch = fetch,
): Promise<ConnectResult> {
  const log = svc.log.child({ module: "social", platform });
  const [st] = q.state
    ? await svc.database.db
        .delete(schema.socialOauthStates)
        .where(and(eq(schema.socialOauthStates.stateHash, sha256(q.state)), eq(schema.socialOauthStates.platform, platform)))
        .returning()
    : [];
  const returnTo = st?.returnTo ?? null;
  const label = SOCIAL_PLATFORM_FACTS[platform].label;
  if (!st || st.expiresAt.getTime() < Date.now())
    return {
      ok: false,
      platform,
      returnTo,
      message: t(msg({ id: "social.connect_expired", message: "This sign-in link expired or was already used. Connect again." })),
    };
  if (!sessionUserId || sessionUserId !== st.userId) {
    log.warn({ userId: st.userId, sessionUserId }, "social connect refused: different or no signed-in account");
    return {
      ok: false,
      platform,
      returnTo,
      message: t(
        msg({
          id: "social.connect_wrong_account",
          message: "Sign in to Reelsaw in this browser as the account that started connecting, then connect again.",
        }),
      ),
    };
  }
  if (q.error || !q.code) {
    log.info({ userId: st.userId, error: q.error }, "social connect declined");
    return {
      ok: false,
      platform,
      returnTo,
      message: t(
        msg({ id: "social.connect_declined", message: msg`${{ label }} did not grant access (${{ why: q.errorDescription ?? q.error ?? "no code" }}).` }),
      ),
    };
  }
  const provider = providerFor(platform);
  if (!provider.configured(svc.config)) return { ok: false, platform, returnTo, message: notOffered(platform).message };
  let identities: ConnectedIdentity[];
  try {
    identities = await provider.connect(providerEnv(svc.config, platform, fetchImpl), {
      code: q.code,
      codeVerifier: st.verifierSealed ? tokenBox(svc.config).decrypt(st.verifierSealed) : null,
    });
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    log.warn({ userId: st.userId, err }, "social connect failed");
    return { ok: false, platform, returnTo, message: err.message };
  }
  const box = tokenBox(svc.config);
  const rows: SocialAccountRow[] = [];
  for (const i of identities) {
    const sealed = sealTokens(box, i.tokens);
    const [row] = await svc.database.db
      .insert(schema.socialAccounts)
      .values({
        id: newId(),
        userId: st.userId,
        platform,
        externalId: i.externalId,
        name: i.name,
        handle: i.handle,
        scopes: i.tokens.scopes ?? [...provider.scopes],
        meta: i.meta,
        ...sealed,
      })
      .onConflictDoUpdate({
        target: [schema.socialAccounts.userId, schema.socialAccounts.platform, schema.socialAccounts.externalId],
        set: {
          name: i.name,
          handle: i.handle,
          scopes: i.tokens.scopes ?? [...provider.scopes],
          meta: i.meta,
          ...sealed,
          status: "active",
          error: null,
          updatedAt: new Date(),
        },
      })
      .returning();
    if (row) rows.push(row);
  }
  log.info({ userId: st.userId, accounts: rows.map((r) => r.id) }, "social account connected");
  return { ok: true, platform, returnTo, accounts: rows.map((r) => accountView(svc.config, r)) };
}

function sealTokens(box: ReturnType<typeof tokenBox>, t: TokenSet) {
  return {
    accessTokenSealed: box.encrypt(t.accessToken),
    refreshTokenSealed: t.refreshToken ? box.encrypt(t.refreshToken) : null,
    expiresAt: t.expiresAt,
  };
}

/** A post's account is gone or cannot post: why, in a sentence. */
export class AccountUnusable extends Error {}

/**
 * The account's access token, refreshed first when it is close to running out. The refresh runs under the account
 * row's lock, so two posts on one account never both spend a rotating refresh token (X and TikTok hand out a new one
 * each time and refuse the old). A refused refresh marks the account for reconnecting, unless the current token still
 * works for now (LinkedIn without refresh tokens): then it is used and the account says when it runs out.
 */
export async function accessTokenFor(svc: Services, accountId: string, fetchImpl: typeof fetch = fetch): Promise<{ token: string; account: SocialAccountRow }> {
  const box = tokenBox(svc.config);
  // the refusal is marked in the unit and thrown after it commits, so the mark is not rolled back with the throw
  const r = await svc.tx(async (u): Promise<{ token: string; account: SocialAccountRow } | { unusable: string }> => {
    const [a] = await u.db.select().from(schema.socialAccounts).where(eq(schema.socialAccounts.id, accountId)).for("update");
    if (!a) throw new AccountUnusable("The account was disconnected.");
    const label = SOCIAL_PLATFORM_FACTS[a.platform].label;
    if (a.status === "reconnect") throw new AccountUnusable(`Reconnect the ${label} account: ${a.error ?? "the platform no longer accepts it"}.`);
    const provider = providerFor(a.platform);
    if (!provider.configured(svc.config)) throw new AccountUnusable(`${label} is no longer set up on this server.`);
    const access = box.open(a.accessTokenSealed);
    const refresh = a.refreshTokenSealed ? box.open(a.refreshTokenSealed) : null;
    const now = Date.now();
    const due = a.expiresAt !== null && a.expiresAt.getTime() - now < provider.refreshWindowSec * 1000;
    if (due && provider.refresh) {
      try {
        const fresh = await provider.refresh(providerEnv(svc.config, a.platform, fetchImpl), {
          accessToken: access.plain,
          refreshToken: refresh?.plain ?? null,
        });
        const [row] = await u.db
          .update(schema.socialAccounts)
          .set({ ...sealTokens(box, fresh), ...(fresh.scopes ? { scopes: fresh.scopes } : {}), error: null, updatedAt: new Date() })
          .where(eq(schema.socialAccounts.id, a.id))
          .returning();
        svc.log.child({ module: "social" }).info({ accountId: a.id, platform: a.platform, userId: a.userId }, "social token refreshed");
        return { token: fresh.accessToken, account: row ?? a };
      } catch (err) {
        if (!(err instanceof ProviderError) || err.kind !== "auth") throw err;
        const stillValid = a.expiresAt && a.expiresAt.getTime() > now;
        await markReconnect(u, a.id, err.message, !!stillValid);
        if (!stillValid) return { unusable: `Reconnect the ${label} account: ${err.message}` };
      }
    }
    // sealed by a previous secret (a rotation): seal again with the current one
    if (!access.current || (refresh && !refresh.current))
      await u.db
        .update(schema.socialAccounts)
        .set({ accessTokenSealed: box.encrypt(access.plain), refreshTokenSealed: refresh ? box.encrypt(refresh.plain) : null })
        .where(eq(schema.socialAccounts.id, a.id));
    return { token: access.plain, account: a };
  });
  if ("unusable" in r) throw new AccountUnusable(r.unusable);
  return r;
}

/** The platform refused the account: it cannot post until reconnected (`warnOnly`: it still works until its token runs out). */
export async function markReconnect(u: Pick<UnitOfWork, "db">, accountId: string, reason: string, warnOnly = false) {
  await u.db
    .update(schema.socialAccounts)
    .set(warnOnly ? { error: reason, updatedAt: new Date() } : { status: "reconnect", error: reason, updatedAt: new Date() })
    .where(eq(schema.socialAccounts.id, accountId));
}

/**
 * Disconnect: posts still waiting for this account are cancelled (events say so), the tokens are deleted with the row,
 * and the platform is asked to forget the grant after commit (best effort: the tokens are already gone here).
 * Past posts stay, with the account's name.
 */
export async function disconnectAccount(svc: Services, userId: string, accountId: string) {
  const box = tokenBox(svc.config);
  const { account, cancelled } = await svc.tx(async (u) => {
    const [a] = await u.db
      .select()
      .from(schema.socialAccounts)
      .where(and(eq(schema.socialAccounts.id, accountId), eq(schema.socialAccounts.userId, userId)))
      .for("update");
    if (!a) throw new AppError("NOT_FOUND", msg({ id: "social.no_such_account", message: "No such connected account" }));
    const waiting = await u.db
      .update(schema.socialPosts)
      .set({ status: "cancelled", seq: sql`${schema.socialPosts.seq} + 1`, nextAttemptAt: null, error: "The account was disconnected.", updatedAt: new Date() })
      .where(and(eq(schema.socialPosts.accountId, a.id), inArray(schema.socialPosts.status, ["scheduled", "queued", "posting"])))
      .returning();
    for (const p of waiting)
      await u.emit("clip.post_cancelled", {
        projectId: p.projectId,
        clipId: p.clipId,
        postId: p.id,
        platform: p.platform,
        accountId: a.id,
        account: p.accountName,
        reason: "The account was disconnected.",
      });
    await u.db.delete(schema.socialAccounts).where(eq(schema.socialAccounts.id, a.id));
    const provider = providerFor(a.platform);
    // revoking needs the tokens; ones sealed under a key that is gone cannot be opened, and the account goes anyway
    let tokens: { accessToken: string; refreshToken: string | null } | null = null;
    if (provider.revoke && provider.configured(svc.config))
      try {
        tokens = { accessToken: box.decrypt(a.accessTokenSealed), refreshToken: a.refreshTokenSealed ? box.decrypt(a.refreshTokenSealed) : null };
      } catch (err) {
        svc.log.child({ module: "social" }).warn({ err, accountId: a.id, platform: a.platform }, "social tokens unreadable; disconnecting without revoking");
      }
    if (tokens) {
      const grant = tokens;
      u.afterCommit(() =>
        provider.revoke?.(providerEnv(svc.config, a.platform), grant).catch((err: unknown) =>
          // best effort: the tokens are deleted here either way; the grant also shows in the platform's own settings
          svc.log.child({ module: "social" }).warn({ err, accountId: a.id, platform: a.platform }, "social revoke failed"),
        ),
      );
    }
    return { account: a, cancelled: waiting.length };
  });
  svc.log.child({ module: "social" }).info({ userId, accountId, platform: account.platform, cancelled }, "social account disconnected");
  const label = SOCIAL_PLATFORM_FACTS[account.platform].label;
  return {
    ok: true as const,
    cancelled,
    message: cancelled
      ? t(
          msg({
            id: "social.disconnected_cancelled",
            message: plural(
              { cancelled },
              {
                one: `Disconnected ${label} (${account.name}); # waiting post was cancelled.`,
                other: `Disconnected ${label} (${account.name}); # waiting posts were cancelled.`,
              },
            ),
          }),
        )
      : t(msg({ id: "social.disconnected", message: msg`Disconnected ${{ label }} (${{ name: account.name }}).` })),
  };
}

/**
 * Accounts whose token runs out soon and that have not posted lately (Instagram's and Threads' 60-day tokens die
 * unused): refreshed in batches by the social worker. Expired connect states go too.
 */
export async function refreshDueAccounts(svc: Services, limit = 50): Promise<number> {
  await svc.database.db.delete(schema.socialOauthStates).where(lt(schema.socialOauthStates.expiresAt, new Date()));
  const soon = new Date(Date.now() + 10 * 86_400_000);
  const due = await svc.database.db
    .select({ id: schema.socialAccounts.id, platform: schema.socialAccounts.platform, expiresAt: schema.socialAccounts.expiresAt })
    .from(schema.socialAccounts)
    .where(
      and(
        eq(schema.socialAccounts.status, "active"),
        isNotNull(schema.socialAccounts.expiresAt),
        lt(schema.socialAccounts.expiresAt, soon),
        gt(schema.socialAccounts.expiresAt, new Date()),
      ),
    )
    .orderBy(asc(schema.socialAccounts.expiresAt))
    .limit(limit);
  let n = 0;
  for (const a of due) {
    const p = providerFor(a.platform);
    if (!p.refresh || !p.configured(svc.config) || !a.expiresAt || a.expiresAt.getTime() - Date.now() > p.refreshWindowSec * 1000) continue;
    try {
      await accessTokenFor(svc, a.id);
      n++;
    } catch (err) {
      // the account is marked (or the platform is down): the next sweep, or the next post, tries again
      svc.log.child({ module: "social" }).warn({ err, accountId: a.id, platform: a.platform }, "social token refresh failed");
    }
  }
  return n;
}

/** Seal every account's tokens with the current secret (after setting SOCIAL_TOKEN_SECRET or rotating it). */
export async function resealAll(svc: Services): Promise<{ resealed: number; unreadable: number }> {
  const box = tokenBox(svc.config);
  let resealed = 0;
  let unreadable = 0;
  let after = "";
  for (;;) {
    const rows = await svc.database.db
      .select()
      .from(schema.socialAccounts)
      .where(gt(schema.socialAccounts.id, after))
      .orderBy(asc(schema.socialAccounts.id))
      .limit(200);
    if (!rows.length) break;
    for (const a of rows) {
      after = a.id;
      try {
        const access = box.open(a.accessTokenSealed);
        const refresh = a.refreshTokenSealed ? box.open(a.refreshTokenSealed) : null;
        if (access.current && (!refresh || refresh.current)) continue;
        await svc.database.db
          .update(schema.socialAccounts)
          .set({ accessTokenSealed: box.encrypt(access.plain), refreshTokenSealed: refresh ? box.encrypt(refresh.plain) : null })
          .where(eq(schema.socialAccounts.id, a.id));
        resealed++;
      } catch {
        // sealed with a secret no longer listed: the account must be reconnected
        await markReconnect({ db: svc.database.db }, a.id, "Its stored sign-in can no longer be read (the token secret changed)");
        unreadable++;
      }
    }
  }
  return { resealed, unreadable };
}
