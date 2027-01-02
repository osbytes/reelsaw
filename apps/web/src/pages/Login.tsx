import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, Navigate, useLocation, Link } from "react-router";
import {
  billingPlanPath,
  FREE_PLAN,
  newProjectPath,
  PENDING_APPROVAL_MESSAGE,
  normalizeSourceUrl,
  SOURCE_URL_PARAM,
  INTERVAL_PARAM,
  PLAN_PARAM,
  REPO_URL,
  resetPasswordPath,
  VERIFY_EMAIL_CALLBACK_PATH,
  VERIFY_EMAIL_EXPIRED_NOTICE,
  VERIFY_EMAIL_SENT_NOTICE,
  shouldOfferResendVerification,
  verifyEmailErrorFromSearch,
} from "@reelsaw/shared";
import { accountNotice, authClient, authErrorText, sendVerificationEmail, signIn, signUp, useSession } from "../lib/auth";
import { Captcha } from "../components/Captcha";
import { ThemeToggle } from "../App";
import { AuthCardHeader } from "../components/AuthCardHeader";
import { useSystemStatus } from "../lib/account";
import { attributionHeaders, identifySignup, track } from "../lib/telemetry";
import { ScrollArea } from "../components/scroll-area";
import { useDocumentTitle } from "../lib/title";
import { Pending } from "../components/ui";
import { Trans, useLingui } from "@lingui/react/macro";

/** Where to go after the next sign-in (a plan picked on the website, or a link pasted into its hero box); kept a day, in localStorage so an email verification link in a new tab still finds it. */
export const AFTER_SIGN_IN_KEY = "reelsaw.afterSignIn";
export function takeAfterSignIn(): string | null {
  try {
    const raw = localStorage.getItem(AFTER_SIGN_IN_KEY);
    if (!raw) return null;
    localStorage.removeItem(AFTER_SIGN_IN_KEY);
    const { to, at } = JSON.parse(raw) as { to: string; at: number };
    return typeof to === "string" && to.startsWith("/") && Date.now() - at < 86_400_000 ? to : null;
  } catch {
    return null;
  }
}
function rememberAfterSignIn(to: string) {
  try {
    localStorage.setItem(AFTER_SIGN_IN_KEY, JSON.stringify({ to, at: Date.now() }));
  } catch {
    /* private mode: the user lands on the projects page instead */
  }
}

/**
 * After a sign-up that has to confirm its email, and after a sign-in refused for the same reason: where the link went
 * and what to do about it. No sign-in form here: with the address and password already in it, it read as the next step,
 * and it can only be refused until the link is opened.
 */
function ConfirmEmailCard(props: {
  email: string;
  waitsForApproval: boolean;
  busy: boolean;
  error: string | null;
  notice: string | null;
  onResend: () => void;
  onSignIn: () => void;
  onOtherAddress: (() => void) | null;
}) {
  const { t } = useLingui();
  const card = useRef<HTMLDivElement>(null);
  // the form that had the focus is gone: start the keyboard and the screen reader at the new card
  useEffect(() => card.current?.focus(), []);
  return (
    <div ref={card} tabIndex={-1} className="flex w-full max-w-[380px] flex-col gap-4 rounded-[18px] border border-line bg-panel p-7 shadow-pop outline-none">
      <AuthCardHeader title={t`Check your email`} />
      <p className="text-sm leading-relaxed text-ink2">
        <Trans>
          We sent a link to <span className="wrap-anywhere font-medium text-ink">{props.email}</span>. Open it to confirm the address; it also signs you in.
        </Trans>
      </p>
      <p className="text-xs leading-relaxed text-ink3">
        <Trans>Nothing there after a minute? Look in the spam folder, or send it again. The link works for 24 hours.</Trans>
      </p>
      {props.waitsForApproval && <p className="text-xs leading-relaxed text-ink2">{accountNotice(PENDING_APPROVAL_MESSAGE)}</p>}
      {(props.error || props.notice) && (
        <p
          role={props.error ? "alert" : "status"}
          className={`rounded-[10px] px-3 py-2 text-sm leading-relaxed text-ink ${props.error ? "bg-err-soft" : "bg-warn-soft"}`}
        >
          {props.error ?? accountNotice(props.notice)}
        </p>
      )}
      <button type="button" className="btn-ghost w-full min-w-[12rem] py-2.5 text-sm" onClick={props.onResend} disabled={props.busy}>
        <Pending busy={props.busy}>{t`Send the link again`}</Pending>
      </button>
      <button type="button" className="w-full text-center text-xs text-ink3 hover:text-ink" onClick={props.onSignIn}>
        <Trans>Already confirmed? Sign in</Trans>
      </button>
      {props.onOtherAddress && (
        <button type="button" className="w-full text-center text-xs text-ink3 hover:text-ink" onClick={props.onOtherAddress}>
          <Trans>Wrong address? Sign up with another</Trans>
        </button>
      )}
    </div>
  );
}

export function LoginPage({ signup = false }: { signup?: boolean }) {
  const { data } = useSession();
  const { t } = useLingui();
  const nav = useNavigate();
  const [mode, setMode] = useState<"login" | "signup">(signup ? "signup" : "login");
  // /signup?plan=pro&interval=year from the pricing page, or /signup?url=… from the website's hero box: remembered
  // now, used after the first sign-in (a signed-in visitor goes through Protected, which takes it straight away)
  const [{ plan, source }] = useState(() => {
    const q = new URLSearchParams(window.location.search);
    const raw = q.get(PLAN_PARAM);
    const plan = raw && /^[a-z0-9_-]{1,40}$/.test(raw) ? raw : null;
    const interval = q.get(INTERVAL_PARAM) === "year" ? "year" : "month";
    const source = normalizeSourceUrl(q.get(SOURCE_URL_PARAM));
    // Free has nothing to buy: that sign-up goes where everyone else's does (a new project), not to the Billing page
    if (plan && plan !== FREE_PLAN) rememberAfterSignIn(billingPlanPath(plan, interval));
    else if (source) rememberAfterSignIn(newProjectPath(source));
    return { plan, source };
  });
  const fromLink = verifyEmailErrorFromSearch(window.location.search);
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const location = useLocation();
  const routedNotice =
    location.state && typeof location.state === "object" && "notice" in location.state && typeof location.state.notice === "string"
      ? location.state.notice
      : null;
  const [expiredLink, setExpiredLink] = useState(fromLink.expired);
  // the address whose confirmation link we are waiting for; in the history entry too, so a reload keeps the card
  const [confirming, setConfirming] = useState<string | null>(() => {
    const s: unknown = location.state;
    return s && typeof s === "object" && "confirmEmail" in s && typeof s.confirmEmail === "string" ? s.confirmEmail : null;
  });
  const [email, setEmail] = useState(fromLink.email ?? confirming ?? "");
  const [notice, setNotice] = useState<string | null>(fromLink.expired ? VERIFY_EMAIL_EXPIRED_NOTICE : routedNotice);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const status = useSystemStatus();
  const signupMode = status.data?.signupMode ?? "open";
  const captcha = status.data?.captcha ?? null;
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const onToken = useCallback((t: string | null) => setCaptchaToken(t), []);
  // a captcha token is single-use: after a failed attempt the widget must be solved again, so it remounts
  const [captchaAttempt, setCaptchaAttempt] = useState(0);
  // arriving from an OAuth authorize redirect (MCP connector): after sign-in, hand the signed query back
  const oauthQuery =
    /(^|&)client_id=/.test(window.location.search.slice(1)) && /(^|&)sig=/.test(window.location.search.slice(1)) ? window.location.search.slice(1) : null;
  const canResend = status.data?.emailEnabled !== false && shouldOfferResendVerification({ errorCode, expiredLink });
  useDocumentTitle(
    confirming
      ? t`Check your email · Reelsaw`
      : expiredLink
        ? t`This link expired · Reelsaw`
        : mode === "signup"
          ? t`Create account · Reelsaw`
          : t`Sign in · Reelsaw`,
  );

  if (data && !oauthQuery) return <Navigate to="/" replace />;

  function waitForConfirmation(address: string) {
    setConfirming(address);
    nav(`/login${oauthQuery ? window.location.search : ""}`, { replace: true, state: { confirmEmail: address } });
  }
  /** Back to the form, with what was typed still in it. */
  function leaveConfirmation(to: "login" | "signup") {
    setConfirming(null);
    setNotice(null);
    setError(null);
    setErrorCode(null);
    setMode(to);
    nav(`/login${oauthQuery ? window.location.search : ""}`, { replace: true });
  }

  async function resend(e?: React.FormEvent) {
    e?.preventDefault();
    if (!email.trim()) return setError(t`Enter the email you signed up with.`);
    setBusy(true);
    setError(null);
    setErrorCode(null);
    const r = await sendVerificationEmail({ email: email.trim(), callbackURL: VERIFY_EMAIL_CALLBACK_PATH });
    setBusy(false);
    if (r.error) {
      setError(authErrorText(r.error, t`Could not send a new link`));
      return;
    }
    setNotice(VERIFY_EMAIL_SENT_NOTICE);
    if (confirming) return;
    setExpiredLink(false);
    setMode("login");
    if (window.location.search) nav("/login", { replace: true, state: { notice: VERIFY_EMAIL_SENT_NOTICE } });
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (expiredLink) return resend(e);
    setBusy(true);
    setError(null);
    setErrorCode(null);
    const fetchOptions = captchaToken ? { headers: { "x-captcha-response": captchaToken } } : undefined;
    // a sign-up also sends where it came from (first touch), for the server's user.signed_up event
    const signUpOptions = { headers: { ...fetchOptions?.headers, ...attributionHeaders() } };
    const res =
      mode === "login"
        ? await signIn.email({ email, password, fetchOptions })
        : await signUp.email({ email, password, name: name || email.split("@")[0]!, callbackURL: VERIFY_EMAIL_CALLBACK_PATH, fetchOptions: signUpOptions });
    if (res.error) {
      setBusy(false);
      setCaptchaToken(null);
      setCaptchaAttempt((n) => n + 1);
      // the password was right and only the link is missing: say where it is, not just "Email not verified"
      if (mode === "login" && res.error.code === "EMAIL_NOT_VERIFIED" && status.data?.emailEnabled !== false) {
        setNotice(null);
        setError(t`This address is not confirmed yet.`);
        return waitForConfirmation(email.trim());
      }
      setErrorCode(res.error.code ?? null);
      return setError(authErrorText(res.error, t`Something went wrong`));
    }
    // Verification is required, so the account exists and there is no session. The link signs them in, so the card says
    // that and nothing else. The password they chose stays here for "Already confirmed? Sign in": a fresh form is where
    // a password manager offers a new strong password, and that sign-in then fails.
    if (mode === "signup" && res.data && res.data.token == null) {
      // the account exists: count it, or the funnel loses every sign-up that has to confirm an email first. Name this
      // browser as the account now: the confirm link often opens elsewhere (a mail app), which would leave the visit
      // that came from the website on an anonymous person nobody signs in as
      if ("user" in res.data && res.data.user?.id) identifySignup(res.data.user.id);
      track("signup_completed", { plan: plan ?? undefined, source_url: !!source, confirm_email: true });
      setBusy(false);
      setCaptchaToken(null);
      setCaptchaAttempt((n) => n + 1);
      setNotice(null);
      setMode("login");
      return waitForConfirmation(email.trim());
    }
    if (oauthQuery) {
      const r = await authClient.$fetch<{ redirect_uri: string }>("/oauth2/continue", { method: "POST", body: { oauth_query: oauthQuery } });
      if (r.data?.redirect_uri) return window.location.assign(r.data.redirect_uri);
      setBusy(false);
      return setError(authErrorText(r.error, t`Could not continue the authorization`));
    }
    setBusy(false);
    track(mode === "signup" ? "signup_completed" : "signin_completed", { plan: plan ?? undefined, source_url: !!source });
    nav(takeAfterSignIn() ?? "/", { replace: true });
  }

  return (
    <ScrollArea className="h-dvh">
      <div className="relative flex min-h-dvh items-center justify-center p-6">
        <ThemeToggle className="absolute end-4 top-4" />
        {confirming ? (
          <ConfirmEmailCard
            email={confirming}
            waitsForApproval={signupMode === "approval"}
            busy={busy}
            error={error}
            notice={notice}
            onResend={() => void resend()}
            onSignIn={() => leaveConfirmation("login")}
            onOtherAddress={signupMode === "closed" ? null : () => leaveConfirmation("signup")}
          />
        ) : (
          <form onSubmit={submit} className="flex w-full max-w-[380px] flex-col gap-4 rounded-[18px] border border-line bg-panel p-7 shadow-pop">
            <AuthCardHeader title={expiredLink ? t`This link expired` : mode === "login" ? t`Sign in` : t`Create account`} />
            {mode === "signup" && (
              <div>
                <label className="label" htmlFor="login-name">
                  <Trans>Name</Trans>
                </label>
                <input id="login-name" className="input" name="name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
              </div>
            )}
            <div>
              <label className="label" htmlFor="login-email">
                <Trans>Email</Trans>
              </label>
              <input
                id="login-email"
                className="input"
                name="email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            {!expiredLink && (
              <div>
                <label className="label" htmlFor="login-password">
                  <Trans>Password</Trans>
                </label>
                <input
                  id="login-password"
                  key={mode}
                  className="input"
                  name="password"
                  type="password"
                  autoComplete={mode === "signup" ? "new-password" : "current-password"}
                  required
                  minLength={8}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
                {mode === "login" && (
                  <p className="mt-1.5 text-end">
                    <Link to={resetPasswordPath(email)} className="text-xs text-ink3 no-underline hover:text-ink">
                      <Trans>Forgot password?</Trans>
                    </Link>
                  </p>
                )}
              </div>
            )}
            {mode === "signup" && plan && (
              <p className="text-xs leading-relaxed text-ink2">
                <Trans>After you sign in, you pick up where you left off: the {plan} plan.</Trans>
              </p>
            )}
            {mode === "signup" && !(plan && plan !== FREE_PLAN) && source && (
              <p className="text-xs leading-relaxed text-ink2">
                <Trans>
                  After you sign in, your link is waiting on the New project page: <span className="break-all font-mono text-ink">{source}</span>
                </Trans>
              </p>
            )}
            {mode === "signup" && signupMode === "approval" && (
              <p className="text-xs leading-relaxed text-ink2">
                <Trans>New accounts wait for an admin to approve them before they can start projects.</Trans>
              </p>
            )}
            {mode === "signup" && (status.data?.termsUrl || status.data?.privacyUrl) && (
              <p className="text-xs leading-relaxed text-ink3">
                {status.data.termsUrl && status.data.privacyUrl ? (
                  <Trans>
                    By creating an account you accept the{" "}
                    <a href={status.data.termsUrl} target="_blank" rel="noreferrer">
                      terms
                    </a>{" "}
                    and{" "}
                    <a href={status.data.privacyUrl} target="_blank" rel="noreferrer">
                      privacy policy
                    </a>
                    .
                  </Trans>
                ) : status.data.termsUrl ? (
                  <Trans>
                    By creating an account you accept the{" "}
                    <a href={status.data.termsUrl} target="_blank" rel="noreferrer">
                      terms
                    </a>
                    .
                  </Trans>
                ) : (
                  <Trans>
                    By creating an account you accept the{" "}
                    <a href={status.data.privacyUrl ?? undefined} target="_blank" rel="noreferrer">
                      privacy policy
                    </a>
                    .
                  </Trans>
                )}
              </p>
            )}
            {oauthQuery && (
              <p className="text-xs leading-relaxed text-ink2">
                <Trans>An application is asking to use Reelsaw on your behalf. Sign in to continue; you can review what it gets on the next screen.</Trans>
              </p>
            )}
            {!expiredLink && captcha && <Captcha key={captchaAttempt} provider={captcha.provider} siteKey={captcha.siteKey} onToken={onToken} />}
            {(error || notice) && (
              <p
                role={error ? "alert" : "status"}
                className={`rounded-[10px] px-3 py-2 text-sm leading-relaxed text-ink ${error ? "bg-err-soft" : "bg-warn-soft"}`}
              >
                {error ?? accountNotice(notice)}
              </p>
            )}
            <button className="btn-primary w-full min-w-[12rem] py-2.5 text-sm" disabled={busy || (!expiredLink && !!captcha && !captchaToken)}>
              <Pending busy={busy}>{expiredLink ? t`Send me a new link` : mode === "login" ? t`Sign in` : t`Create account`}</Pending>
            </button>
            {canResend && !expiredLink && (
              <button
                type="button"
                className="w-full min-w-[12rem] text-center text-xs text-ink3 hover:text-ink"
                onClick={() => void resend()}
                disabled={busy || !email.trim()}
              >
                <Trans>Send a new confirmation</Trans>
              </button>
            )}
            {signupMode !== "closed" ? (
              <button
                type="button"
                className="w-full text-center text-xs text-ink3 hover:text-ink"
                onClick={() => {
                  setMode(mode === "login" ? "signup" : "login");
                  setExpiredLink(false);
                }}
              >
                {mode === "login" ? t`Need an account? Sign up` : t`Have an account? Sign in`}
              </button>
            ) : (
              <p className="min-h-4 text-center text-xs text-ink3">
                <Trans>Sign-ups are closed on this instance.</Trans>
              </p>
            )}
          </form>
        )}
        <p className="absolute inset-x-0 bottom-4 text-center text-xs text-ink3">
          <a href={REPO_URL} target="_blank" rel="noreferrer" className="text-ink3 no-underline hover:text-acc-text">
            {"github.com/osbytes/reelsaw"}
          </a>
        </p>
      </div>
    </ScrollArea>
  );
}
