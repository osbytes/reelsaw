# Social posting

Reelsaw posts rendered clips to the social accounts a user connects: YouTube Shorts, TikTok, Instagram Reels,
Facebook Reels (Pages), X, LinkedIn and Threads. A clip can go out now or at a set time (up to a year ahead),
and a project can post every new clip automatically. The same services back three surfaces:

| Surface | Where |
| --- | --- |
| App | Settings → Social accounts (connect, reconnect, disconnect); a clip's ⋯ menu → Post to social… (post, schedule, the clip's posts with cancel / retry, the project's auto-post choice); the project's activity |
| MCP | `post_clip` with `action` accounts, connect, disconnect, post, posts, cancel, retry; `get_clip` lists a clip's posts; `update_project { settings: { autoPost } }` |
| CLI | `reelsaw social …` (docs/TROUBLESHOOTING.md lists the subcommands) |

Nothing here works until the operator registers a developer app with each platform. A platform whose
credentials are not set is hidden in the app and reported as `available: false` over MCP. Reelsaw does not
ship shared credentials: every install, the hosted one included, brings its own apps.

## Setting up a platform

1. Create the developer app on the platform (sections below), with the redirect URI
   `<SOCIAL_REDIRECT_BASE_URL or APP_URL>/api/social/callback/<platform>`, where `<platform>` is
   `youtube`, `tiktok`, `instagram`, `facebook`, `x`, `linkedin` or `threads`. `post_clip action accounts`
   and `reelsaw social <email> --json` print the exact URI for each platform.
2. Put the app's id and secret in `.env` (both or neither; one alone stops the server at boot) and restart.
3. Connect an account in Settings → Social accounts. The platform's consent screen lists the scopes below.

Platforms review apps before they work for the public. Until then, most only let the app's own developers
or testers connect, and some limit what they may post. Plan for that review before promising the feature
to users.

### YouTube

- Google Cloud console: enable **YouTube Data API v3**, create an OAuth client of type *Web application*,
  add the redirect URI. `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`.
- Scopes: `youtube.upload`, `youtube.readonly` (the channel's name).
- Review: while the OAuth consent screen is in *Testing*, only listed test users can connect, and their
  refresh tokens expire after 7 days. Publishing the app for everyone requires Google's verification of
  the sensitive `youtube.upload` scope. Projects created after July 2020 that have not passed the
  YouTube API Services audit can only upload as **private**; request the audit (YouTube API Services
  compliance review) to post public or unlisted videos.
- Limits: the API quota (10,000 units a day by default; an upload costs 1,600). When it runs out,
  posts wait an hour at a time until the quota resets. A Short must be vertical and at most 3 minutes.
- Upload: resumable, in 8 MiB chunks; a retry continues from the byte YouTube has.

### TikTok

- TikTok for Developers: create an app with **Login Kit** and the **Content Posting API** (Direct Post
  enabled), add the redirect URI. `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`.
- Scopes: `user.info.basic`, `user.info.profile`, `video.publish`.
- Review: an unaudited app can only post **private** (`SELF_ONLY`) videos, and only to accounts set to
  private. TikTok's audit checks the posting screen against its Direct Post UX guidelines (show the
  creator's name, let the user pick privacy with no preset, show the interaction toggles and the music
  usage confirmation, say the post may take a few minutes). Reelsaw's dialog asks for the account,
  privacy and text, and Reelsaw checks `creator_info` before every post, but the dialog does not yet show
  every element those guidelines list (no comment / duet / stitch toggles, no commercial-content
  disclosure): an operator applying for the audit should expect to extend it.
- Limits: about 15 posts a day per creator through the API; Reelsaw waits instead of exceeding it.
  Videos up to 10 minutes.
- Upload: one PUT up to 64 MB, otherwise 10 MB chunks; Reelsaw polls the publish status until TikTok
  reports it complete.

### Instagram

- Meta for Developers: an app with the **Instagram API with Instagram Login** product, the redirect URI
  under its business login settings. `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET` (the Instagram app id and
  secret shown in that product, not the Facebook app's).
- Accounts: Instagram **professional** accounts only (Business or Creator). Personal accounts cannot post
  through the API.
- Scopes: `instagram_business_basic`, `instagram_business_content_publish`.
- Review: App Review with Advanced Access for both permissions before accounts outside the app's roles
  can connect; Business Verification of the operator.
- Tokens: 60-day tokens, refreshed by Reelsaw 10 days before they run out (a refresh needs the token to be
  at least a day old, and the account to stay connected).
- Limits: 50 API posts per 24 hours per account (`content_publishing_limit`; Reelsaw stays under it).
  Reels up to 15 minutes.
- Upload: a Reels container with a resumable upload to `rupload.facebook.com`, then `media_publish` once the
  container is FINISHED.

### Facebook

- Meta for Developers: an app with **Facebook Login for Business**, the redirect URI as a valid OAuth
  redirect URI. `FACEBOOK_APP_ID`, `FACEBOOK_APP_SECRET`.
- Accounts: one connected account per Facebook **Page** the person manages with permission to create
  content. Personal profiles cannot post Reels through the API.
- Scopes: `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`.
- Review: App Review with Advanced Access for those permissions, and Business Verification.
- Tokens: Page tokens from a long-lived user token do not expire; when the person changes their password
  or removes the app, the account is marked "needs reconnecting".
- Limits: Reels 3 to 90 seconds, vertical.

### X

- X Developer Portal: a project and app with **OAuth 2.0** turned on, type *Web App* (confidential client),
  the redirect URI as callback URL. `X_CLIENT_ID`, `X_CLIENT_SECRET`.
- Scopes: `tweet.read`, `tweet.write`, `users.read`, `media.write`, `offline.access`.
- Cost: posting and media upload need a paid API access tier; the free tier's write allowance is small and
  changes. Check the current pricing before enabling it.
- Limits: 280 weighted characters (Reelsaw shortens the text, keeping hashtags), videos up to 140 seconds
  (longer needs X Premium on the posting account). Rate limits come back as 429s and are waited out.
- Upload: the v2 media endpoints (initialize, append in 4 MB segments, finalize, then status until the video
  is processed), then the post.

### LinkedIn

- LinkedIn Developers: an app with the **Share on LinkedIn** and **Sign In with LinkedIn using OpenID
  Connect** products, the redirect URI under Auth. `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET`.
- Scopes: `openid`, `profile`, `w_member_social` (posts as the member; Company Pages need the Community
  Management API, which is not supported yet).
- Tokens: 60-day access tokens; LinkedIn issues refresh tokens only to approved partners, so a member
  reconnects when the token runs out (the account shows "needs reconnecting").
- API version: the `LinkedIn-Version` header is pinned in `apps/server/src/social/providers/linkedin.ts`;
  LinkedIn retires versions after about a year, so bump it with each release cycle.
- Limits: 150 member posts a day; videos up to 15 minutes.

### Threads

- Meta for Developers: an app with the **Threads API** use case, the redirect URI under its settings.
  `THREADS_APP_ID`, `THREADS_APP_SECRET`.
- Scopes: `threads_basic`, `threads_content_publish`.
- Review: App Review for both permissions before accounts outside the app's roles can connect.
- Threads fetches the video from a URL instead of taking an upload. Reelsaw makes a one-day share link for
  the clip (it shows under Settings → Share links as "Social post"), so `APP_URL` must be reachable from the
  internet. A server on a private network cannot post to Threads.
- Limits: 250 API posts a day; 500 characters of text, one topic tag; videos up to 5 minutes.

## How a post runs

- **One row per post** (`social_posts`): clip, account, text overrides, privacy, scheduled time, status
  (`scheduled → queued → posting → published | failed | cancelled`), attempts, the platform's post id and
  link, and the last error. Each change emits a project event (`clip.post_scheduled`, `clip.posted`,
  `clip.post_failed`, `clip.post_cancelled`), shown in the activity panel and in `get_project_events`.
- **The job** is a pg-boss job on the `social.publish` queue, versioned by the row's `seq`: cancelling or
  retrying bumps it, so a stale job finds nothing to do. A job claims its row with a conditional update, so
  two workers never upload the same post.
- **Retries** use the row's own schedule (1 min, 5 min, 15 min, 1 h, 3 h, 6 h, then failed). Rate limits,
  daily limits, a clip still rendering and a platform still processing the video wait without using an
  attempt, for up to 3 days from the start of the run (when the post was asked for, its scheduled time, or a
  retry). A sweep every 5 minutes requeues posts whose worker died.
- **Idempotency.** Each provider saves a checkpoint before every step that cannot be repeated (the upload
  session, the container or publish id, the chunks sent). A retry resumes from it: YouTube asks the upload
  session how much it has, Meta and TikTok check the container or publish status. The one step that makes a
  post public is recorded as begun before the request goes out; if its answer is lost, the post fails as
  **uncertain** and is never sent again on Reelsaw's own. Check the account, then retry it by hand
  (`retry` clears the checkpoint) or leave it.
- **What a retry resumes.** A refusal from the platform (a container in ERROR or EXPIRED, a TikTok publish that
  FAILED, a LinkedIn video whose processing failed, a YouTube video it rejected) drops the checkpoint, so `retry`
  starts over with a new upload. Any other failure keeps it only when the platform may already hold the post (the
  last chunk was sent, the publish call began): the retry then asks the platform about that upload instead of
  sending a second one. Anything earlier starts over. A TikTok upload whose last chunk may have arrived is never
  started again: Reelsaw asks the publish status first, and a refused resend of that chunk fails as uncertain.
- **Re-renders.** The checkpoint names the render it uploaded. If the clip was re-rendered before the post went out,
  the post starts over with the new render, unless the platform may already hold the old one: then it fails as
  uncertain, for the owner to check and retry.
- **Text.** The post uses the clip's title, caption and hashtags unless overridden, shaped per platform
  (YouTube title 100 chars, X's weighted 280, LinkedIn's escaped markup, one tag on Threads).
- **Privacy** is public, unlisted or private where the platform has the choice; Instagram, Facebook, X and Threads
  only post publicly. A post is never made more visible than asked: a manual post with a privacy the platform lacks
  is refused, and an auto-post records a failed post for that account saying why, without posting.
- **Auto-post.** `settings.autoPost = { accountIds, privacy }` on a project posts every new clip: each clip created
  after the setting was turned on (the server stamps `since`), once its first render is done. Clips that existed
  before are not posted, even when a new style re-renders them, and a re-render of a posted clip is not posted again
  (one row per clip and account, enforced by a unique index). `privacy` defaults to private, so accounts on
  public-only platforms are skipped unless public is chosen. Accounts that were disconnected meanwhile are skipped.

## Tokens

Access and refresh tokens are sealed with AES-256-GCM under a key derived from `SOCIAL_TOKEN_SECRET`
(default: `BETTER_AUTH_SECRET`) and only opened in the worker that posts or refreshes. They never appear in
the API, MCP, logs (the log redacts token fields) or issue reports. A sweep refreshes tokens that run out
within each platform's window; a refusal marks the account "needs reconnecting" and its posts fail with that
reason.

To rotate the key:

1. Set `SOCIAL_TOKEN_SECRET_PREVIOUS` to the current key (comma-separate several) and `SOCIAL_TOKEN_SECRET`
   to a new one, then restart. Tokens sealed with the old key still open.
2. Run `reelsaw social reseal`. It seals every token with the new key and reports any it could not read
   (those accounts must reconnect).
3. Remove `SOCIAL_TOKEN_SECRET_PREVIOUS` and restart.

Disconnecting an account deletes its tokens, cancels its waiting posts and asks the platform to revoke the
grant where the platform offers that (Google, TikTok, X and LinkedIn, best effort; for Meta apps the person removes the app in their settings).

## Connecting safely

The sign-in starts from Reelsaw (a random `state`, stored hashed for 15 minutes, with a PKCE verifier where
the platform supports it), and the callback only completes for the same signed-in user who started it, so
a link from someone else cannot attach their account to yours. `reelsaw social connect <email> <platform>`
prints the URL for an operator to hand to that user.

## Not supported yet

- LinkedIn Company Pages, Instagram and Facebook carousels, YouTube thumbnails and playlists.
- Per-platform options beyond privacy (TikTok's comment / duet / stitch toggles, X reply settings).
- Analytics (views, likes) of published posts.
