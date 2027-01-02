import { createAuthClient } from "better-auth/react";
import { apiKeyClient } from "@better-auth/api-key/client";
import { t } from "@lingui/core/macro";
import { serverUnreachableText } from "./errors";
import {
  CONFIRM_EMAIL_THEN_SIGN_IN,
  MUST_CHANGE_PASSWORD_COPY,
  MUST_CHANGE_PASSWORD_MESSAGE,
  MUST_CHANGE_PASSWORD_REUSE,
  PENDING_APPROVAL_MESSAGE,
  REPEAT_SIGN_UP_KEEPS_FIRST_PASSWORD,
  RESET_PASSWORD_DONE_NOTICE,
  RESET_PASSWORD_EXPIRED_NOTICE,
  RESET_PASSWORD_SENT_NOTICE,
  RESET_PASSWORD_UNAVAILABLE,
  VERIFY_EMAIL_EXPIRED_NOTICE,
  VERIFY_EMAIL_SENT_NOTICE,
} from "@reelsaw/shared";

/**
 * A request that gets no response at all (server down, connection refused) answers as `Response.error()` (status 0)
 * instead of rejecting, so better-fetch returns `{ error: { status: 0 } }` and every caller shows authErrorText rather
 * than leaving a busy form hanging. An abort still rejects.
 */
const authFetch: typeof fetch = (input, init) =>
  fetch(input, init).catch((err: unknown) => {
    if (init?.signal?.aborted) throw err;
    return Response.error();
  });

export const authClient = createAuthClient({ baseURL: window.location.origin, plugins: [apiKeyClient()], fetchOptions: { customFetchImpl: authFetch } });
export const { useSession, signIn, signUp, signOut, sendVerificationEmail, requestPasswordReset, resetPassword } = authClient;

/**
 * The sentence for a failed auth-client call (`{ error }` from signIn, signUp, `$fetch`, …): the server's own message
 * when it sent one, a "can't reach the server" line with the status when something else answered (a proxy's 502,
 * another app's 404 on the same port), and the caller's fallback otherwise. The one way to show these errors, so a
 * dead server never reads as a bare "Something went wrong".
 */
export function authErrorText(
  error: { status?: number; code?: string | undefined; message?: string | undefined } | null | undefined,
  fallback: string,
): string {
  if (!error) return fallback;
  if (error.code === "INVALID_ORIGIN")
    return t`The server does not accept sign-ins from this address (${window.location.origin}). Open Reelsaw at the address it is configured for (APP_URL).`;
  if (error.message) return accountNotice(error.message);
  if (error.status === 0 || error.status === 404 || (error.status ?? 0) >= 500) return serverUnreachableText(error.status);
  return fallback;
}

/**
 * The sign-in and reset sentences @reelsaw/shared keeps in English (one story for the server and the app), in the
 * active locale. A notice built from several of them (`unverifiedSignInMessage`) is translated sentence by sentence;
 * text that is none of them (a server message, already in the requester's locale) comes back as it is.
 */
export function accountNotice(text: string): string;
export function accountNotice(text: string | null): string | null;
export function accountNotice(text: string | null): string | null {
  if (!text) return text;
  const known: Array<[string, () => string]> = [
    [PENDING_APPROVAL_MESSAGE, () => t`Your account is waiting for an admin to approve it.`],
    [CONFIRM_EMAIL_THEN_SIGN_IN, () => t`Confirm the link we sent to your email, then sign in.`],
    [REPEAT_SIGN_UP_KEEPS_FIRST_PASSWORD, () => t`The password from your first sign-up is the one on the account. Sign in with that, or reset it.`],
    [VERIFY_EMAIL_EXPIRED_NOTICE, () => t`This confirmation link has expired. Send a new one and we will email it. It works for 24 hours.`],
    [VERIFY_EMAIL_SENT_NOTICE, () => t`If this address still needs confirming, we sent a new link. It works for 24 hours.`],
    [RESET_PASSWORD_SENT_NOTICE, () => t`If this address has an account, we sent a reset link. It works for 24 hours.`],
    [RESET_PASSWORD_EXPIRED_NOTICE, () => t`This reset link has expired. Send a new one and we will email it. It works for 24 hours.`],
    [RESET_PASSWORD_DONE_NOTICE, () => t`Your password is changed. Sign in with the new one; other devices are signed out.`],
    [RESET_PASSWORD_UNAVAILABLE, () => t`Password reset needs email on this instance. Ask an admin, or sign in if you still know the password.`],
    [MUST_CHANGE_PASSWORD_MESSAGE, () => t`Choose a new password before using this account.`],
    [MUST_CHANGE_PASSWORD_COPY, () => t`An operator set a temporary password. Choose yours to continue; you will not need the temporary one after this.`],
    [MUST_CHANGE_PASSWORD_REUSE, () => t`Choose a different password from the temporary one.`],
    ["Use at least 8 characters.", () => t`Use at least 8 characters.`],
    ["Use at most 128 characters.", () => t`Use at most 128 characters.`],
  ];
  let out = text;
  for (const [en, local] of known) if (out.includes(en)) out = out.split(en).join(local());
  return out;
}
