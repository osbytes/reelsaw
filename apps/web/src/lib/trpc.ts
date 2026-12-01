import { createTRPCContext } from "@trpc/tanstack-react-query";
import { createTRPCClient, httpBatchLink, httpSubscriptionLink, splitLink, TRPCClientError } from "@trpc/client";
import type { AppRouter } from "@reelsaw/server";
import { FetchEventSource } from "./sse";
import { noteServerBuild } from "./stale-chunk";
import { activeLocale } from "./i18n";
import { serverUnreachableText } from "./errors";

/** Errors and notices come back in the app's language (apps/server/src/i18n.ts). */
const localeHeaders = () => ({ "x-reelsaw-locale": activeLocale() });

export const { TRPCProvider, useTRPC, useTRPCClient } = createTRPCContext<AppRouter>();

/** The session ended (401): main.tsx's query cache refetches the session and the app redirects to sign-in. */
export const isUnauthorized = (err: unknown) => err instanceof TRPCClientError && err.data?.code === "UNAUTHORIZED";

export function makeTrpcClient() {
  return createTRPCClient<AppRouter>({
    links: [
      splitLink({
        condition: (op) => op.type === "subscription",
        true: httpSubscriptionLink({
          url: "/api/trpc",
          // fetch, not EventSource, so the request carries traceparent (see lib/sse.ts)
          EventSource: FetchEventSource,
          eventSourceOptions: () => ({ withCredentials: true, headers: localeHeaders() }),
        }),
        false: httpBatchLink({
          url: "/api/trpc",
          headers: localeHeaders,
          fetch: async (url, opts) => {
            // tRPC types `signal` as `AbortSignal | undefined`, which RequestInit does not allow with exactOptionalPropertyTypes
            const init = { ...(opts as RequestInit | undefined), credentials: "include" as const };
            const res = await fetch(url, init).catch((err: unknown) => {
              if (init.signal?.aborted) throw err;
              throw new Error(serverUnreachableText(0), { cause: err });
            });
            noteServerBuild(res.headers.get("x-reelsaw-build"));
            // Reelsaw always answers tRPC in JSON; an HTML page or empty body is someone else (a proxy, another app on the
            // port): a sentence for every `error.message` in the app instead of `Unexpected token '<'`
            if (!res.ok && !res.headers.get("content-type")?.includes("json")) throw new Error(serverUnreachableText(res.status));
            return res;
          },
        }),
      }),
    ],
  });
}
