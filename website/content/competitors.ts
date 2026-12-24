import { msg } from "@lingui/core/runtime-macro";
import { t } from "@/lib/i18n";
import { CHECKED } from "./reelsaw";
import type { Competitor } from "./types";

const notStated = t(msg`Not stated on the pricing page`);

const pickThemNoInstall = t(
  msg`You want a large caption-style library, or posting and scheduling with no developer app to register on each platform, in a product you don't install.`,
);

/** These entries' facts were re-read on their own dates; the other entries keep the shared CHECKED. */
const OPUS_CHECKED = "2026-12-22";
const KLAP_CHECKED = "2026-12-09";
const VIZARD_CHECKED = "2026-12-24";
const SUBMAGIC_CHECKED = "2026-12-11";
const QUSO_CHECKED = "2026-12-13";
const OPENSHORTS_CHECKED = "2026-12-14";

const pickReelsawMeter = t(msg`You clip long sources every week: self-host with no meter, or hosted Starter at $12/mo for 100 source minutes, watermark-free.`);

export const COMPETITORS: Competitor[] = [
  {
    slug: "opus-clip",
    name: "Opus Clip",
    site: "https://www.opus.pro",
    pricingUrl: "https://www.opus.pro/pricing",
    checked: OPUS_CHECKED,
    metaTitle: t(msg`Free, open-source Opus Clip alternative you self-host`),
    metaDescription: t(
      msg`Reelsaw vs Opus Clip: a self-hosted, open-source AI clipper with no watermark and no credits, compared with Opus Clip's Free, $15 and $29 plans.`,
    ),
    h1: t(msg`The open-source Opus Clip alternative you run yourself`),
    intro: [
      t(
        msg`Opus Clip is the best-known AI clipping service: paste a link, get vertical clips with captions and B-roll, and pay by plan. Reelsaw does the clipping part of that job as software you install, so the questions are what you give up, what you gain, and what each actually costs.`,
      ),
      t(
        msg`This page keeps to what both products document. Opus Clip's prices come from its public pricing page on the date below; Reelsaw's claims come from its README and source.`,
      ),
    ],
    pricing: {
      summary: t(msg`Four plans. The free plan watermarks captions and expires exports after three days; watermark-free export starts at $15 a month.`),
      plans: [
        {
          name: t(msg`Free`),
          price: "$0",
          includes: t(
            msg`60 credits a month, captions with watermark, clips picked from speech only, MP4 export for 3 days at up to 1080p, media expires after 3 days, 1 brand template, no B-roll, no posting, no API`,
          ),
        },
        {
          name: t(msg`Starter`),
          price: t(msg`$15/mo`),
          includes: t(
            msg`150 processing minutes a month, watermark-free export, 30-day export window, media kept 29 days, pause and filler removal, posting to YouTube Shorts, TikTok and Instagram, 3 AI-image and 3 stock B-roll clips a month, 1 brand template`,
          ),
        },
        {
          name: t(msg`Pro`),
          price: t(msg`$29/mo`),
          includes: t(
            msg`300 processing minutes a month, no export limit, video dubbing, bad-take removal, 50 AI-image B-roll clips a day and unlimited stock, AI video B-roll, imports from Twitch, Zoom and other links, social scheduler, Video Editing API, Scheduler API, MCP connector, Zapier (up to 300 credits/mo), 2 to 4 users, up to 4 brand templates, 100 GB storage`,
          ),
        },
        { name: t(msg`Business`), price: t(msg`Custom`), includes: t(msg`Everything in Pro, CMS integration, unlimited seats and storage`) },
      ],
      note: t(
        msg`The pricing page shows no yearly prices and no minute allowances. The allowances here are from Opus Clip's help centre, which counts Free in credits and the paid plans in processing minutes, and says unused Free credits do not roll over.`,
      ),
    },
    glance: { openSource: "no", selfHost: "no", local: "no" },
    them: {
      entry: t(msg`$15/mo (Starter) for watermark-free export; $0 with a watermark`),
      free: t(msg`Yes: watermarked captions, 3-day export window, 3-day media storage`),
      watermark: t(msg`On the free plan; removed from Starter up`),
      openSource: t(msg`No`),
      selfHost: t(msg`No, cloud only`),
      local: t(msg`No, the video is uploaded to the vendor`),
      providers: t(msg`Opus Clip's own models; not configurable`),
      moments: t(msg`Yes`),
      reframe: t(msg`Yes`),
      captions: t(msg`Yes, large caption-style library`),
      fillers: t(msg`Pause and filler removal from Starter; bad-take removal on Pro and up`),
      dubbing: t(msg`Video dubbing on Pro and up`),
      publishing: t(
        msg`Posting to YouTube Shorts, TikTok and Instagram from Starter; on Pro also Facebook, LinkedIn, X, Pinterest, Threads and Bluesky, with a scheduler and Scheduler API`,
      ),
      agents: t(msg`Video Editing API, MCP connector and Zapier on Pro and up`),
      cap: t(msg`60 credits a month on Free, 150 processing minutes on Starter, 300 on Pro; media and exports expire on Free and Starter`),
      accounts: t(msg`2 to 4 users on Pro, unlimited on Business`),
    },
    betterAt: [
      t(msg`Zero setup: nothing to install, nothing to keep running.`),
      t(
        msg`B-roll: AI-image, stock and AI-video B-roll are built into the paid plans. Reelsaw can overlay library or stock B-roll you pick; it does not auto-insert matched B-roll or generate AI video.`,
      ),
      t(msg`Caption styling breadth and brand templates.`),
      t(
        msg`Posting and scheduling to nine platforms on Pro with nothing to register. Reelsaw posts and schedules to seven once the server has each platform's developer app set up, and does not post to Pinterest or Bluesky.`,
      ),
      t(msg`Video dubbing and AI voice-over on paid plans; Reelsaw does neither.`),
    ],
    pickThem: [
      pickThemNoInstall,
      t(msg`You rely on auto B-roll, a large caption-style library, or scheduled posting to Pinterest or Bluesky.`),
      t(
        msg`You want a hosted plan with more minutes for the price: Starter is $15 for 150 processing minutes a month, against $12 for 100 source minutes on hosted Reelsaw.`,
      ),
    ],
    pickReelsaw: [
      pickReelsawMeter,
      t(msg`The source video must stay on your hardware (clients, pre-release content, internal recordings).`),
      t(msg`You want to read, change or automate the pipeline: MCP, CLI, your own models, your own judge model.`),
      t(msg`You run a team and want accounts, approval and quotas without a per-seat price.`),
    ],
    faqs: [
      {
        q: t(msg`Is there a free alternative to Opus Clip?`),
        a: t(
          msg`Reelsaw is free software under the AGPL-3.0. Install it on your own machine with one command and there is no plan, no credit meter and no watermark. Your only costs are the hardware and, if you pick cloud models, their per-call price. A hosted Free plan at app.reelsaw.com runs the same code (first video up to 60 minutes, then 20 minutes a month, with a watermark); Starter is $12/mo for 100 source minutes, watermark-free, against 150 processing minutes for $15/mo on Opus Clip Starter.`,
        ),
      },
      {
        q: t(msg`Is there an open-source alternative to Opus Clip?`),
        a: t(
          msg`Yes. Reelsaw's source is on GitHub under the AGPL-3.0, written in TypeScript. OpenShorts is another open-source option, MIT-licensed and Python-based, with a hosted tier.`,
        ),
      },
      {
        q: t(msg`Does Opus Clip's free plan add a watermark?`),
        a: t(
          msg`Its pricing page lists captions 'with watermark' on the Free plan and watermark-free export from the Starter plan ($15/mo) upward, as of ${{ checked: OPUS_CHECKED }}.`,
        ),
      },
      {
        q: t(msg`Can I automate Opus Clip or Reelsaw from an agent?`),
        a: t(
          msg`Both. Opus Clip offers a Video Editing API, an MCP connector and Zapier on its Pro plan. Reelsaw ships an MCP server, signed webhooks (which Zapier, Make and n8n can subscribe to) and an operator CLI on every install, with no plan gate, including the hosted Free plan.`,
        ),
      },
    ],
    sources: [
      { href: "https://www.opus.pro/pricing", label: t(msg`Opus Clip pricing, checked ${{ checked: OPUS_CHECKED }} on the vendor's public pricing page`) },
      {
        href: "https://help.opus.pro/docs/article/plans-and-credits",
        label: t(msg`Opus Clip help: plans and monthly minutes, checked ${{ checked: OPUS_CHECKED }}`),
      },
      { href: "https://github.com/osbytes/reelsaw#readme", label: t(msg`Reelsaw README and source`) },
    ],
  },
  {
    slug: "klap",
    name: "Klap",
    site: "https://klap.app",
    pricingUrl: "https://klap.app/pricing",
    checked: KLAP_CHECKED,
    metaTitle: t(msg`Open-source Klap alternative with no clip quota`),
    metaDescription: t(
      msg`Reelsaw vs Klap: Klap sells 100 to 1,000 clips a month from $14.50/mo billed yearly ($29 monthly); Reelsaw is open source you self-host, with no quota and no watermark.`,
    ),
    h1: t(msg`Klap alternative: unlimited clips on your own machine`),
    intro: [
      t(
        msg`Klap prices by clips per month and bundles publishing to TikTok, Instagram and LinkedIn. Reelsaw is open-source software that turns long videos into vertical clips on hardware you control, and can post or schedule clips to the accounts you connect (on a server with each platform's developer app set up); a hosted plan meters source minutes, never clips.`,
      ),
      t(msg`Below is what Klap's pricing page showed when checked, what Reelsaw does for the same job, and when each is the better pick.`),
    ],
    pricing: {
      summary: t(msg`Three plans measured in clips per month; yearly billing is half the monthly price and grants the year's clips up front.`),
      plans: [
        {
          name: t(msg`Basic`),
          price: t(msg`$29/mo, or $14.50/mo billed yearly ($174/yr)`),
          includes: t(
            msg`100 clips a month from sources up to 3 hours, virality scores, active-speaker reframing, captions in 99+ languages, scheduling to TikTok, YouTube, Instagram, LinkedIn and Facebook with unlimited accounts, analytics, no watermark`,
          ),
        },
        { name: t(msg`Pro`), price: t(msg`$59/mo, or $29.50/mo billed yearly ($354/yr)`), includes: t(msg`300 clips a month, same features`) },
        { name: t(msg`Pro+`), price: t(msg`$189/mo, or $94.50/mo billed yearly ($1,134/yr)`), includes: t(msg`1,000 clips a month, same features`) },
      ],
      note: t(
        msg`A clip is each short Klap generates; source length does not count. The free trial is one video, which can be previewed and edited but not downloaded or posted. Export resolution was not stated. The API is priced separately per video, short and export.`,
      ),
    },
    glance: { openSource: "no", selfHost: "no", local: "no" },
    them: {
      entry: t(msg`$29/mo, or $14.50/mo billed yearly (Basic, 100 clips/mo)`),
      free: t(msg`No free plan: a one-video trial you can preview and edit but not download or post`),
      watermark: t(msg`None on paid plans`),
      openSource: t(msg`No`),
      selfHost: t(msg`No, cloud only`),
      local: t(msg`No, the video is uploaded to the vendor`),
      providers: t(msg`Klap's own models; not configurable`),
      moments: t(msg`Yes`),
      reframe: t(msg`Yes`),
      captions: t(msg`Yes`),
      fillers: notStated,
      dubbing: notStated,
      publishing: t(msg`Yes: TikTok, YouTube, Instagram, LinkedIn and Facebook, unlimited accounts, scheduling and analytics`),
      agents: t(
        msg`Pay-as-you-go API ($0.44 per input video, $0.32 per short, $0.48 per export), with an MCP server, a ChatGPT app, a Claude connector, Zapier and n8n on top of it`,
      ),
      cap: t(msg`100, 300 or 1,000 clips a month by plan`),
      accounts: t(msg`Pro+ is positioned for teams`),
    },
    betterAt: [
      t(
        msg`Publishing, scheduling and analytics with nothing to set up. Reelsaw posts and schedules only once the server has each platform's developer app, and has no post analytics.`,
      ),
      t(msg`Predictable monthly clip budget if your output is steady.`),
    ],
    pickThem: [
      t(msg`You post straight from the tool and want the analytics in the same place.`),
      pickThemNoInstall,
      t(msg`Your volume fits a 100-clip tier and yearly billing is fine.`),
    ],
    pickReelsaw: [
      pickReelsawMeter,
      t(msg`You want more than a fixed number of clips a month, or you batch-process back catalogues.`),
      t(msg`You need the source video to stay private.`),
      t(msg`You want an agent or script to drive the whole pipeline through the MCP server or CLI without paying per video, short and export.`),
      t(msg`You want to pick the language and transcription models yourself, including fully local ones.`),
    ],
    faqs: [
      {
        q: t(msg`Does Klap have a free plan?`),
        a: t(
          msg`No. When checked on ${{ checked: KLAP_CHECKED }} it offered a one-video trial with no card: the clips can be previewed and edited, but downloading or posting them needs Basic ($29/mo, or $14.50/mo billed yearly) or above.`,
        ),
      },
      {
        q: t(msg`Is Reelsaw really unlimited?`),
        a: t(
          msg`Self-hosted: yes. There is no quota in the software. Throughput is set by your hardware and, with cloud models, by their rate limits. Admins can set per-user quotas on a shared install if they want to. Hosted plans meter minutes of source video per month, never a clip count.`,
        ),
      },
      {
        q: t(msg`Can Reelsaw post to TikTok or Instagram for me?`),
        a: t(
          msg`Yes, where the server has each platform's developer app set up: post or schedule a rendered clip to connected YouTube, TikTok, Instagram, Facebook, X, LinkedIn or Threads accounts, or have a project post every new clip. Platforms review apps first (TikTok before posts can be public). Export all still gives every clip a paste-ready caption, a YouTube Data API body and a TikTok Content Posting API body, for a scheduler or script.`,
        ),
      },
    ],
    sources: [
      { href: "https://klap.app/pricing", label: t(msg`Klap pricing, checked ${{ checked: KLAP_CHECKED }}`) },
      { href: "https://klap.app/api", label: t(msg`Klap API pricing and integrations, checked ${{ checked: KLAP_CHECKED }}`) },
      { href: "https://github.com/osbytes/reelsaw#readme", label: t(msg`Reelsaw README and source`) },
    ],
  },
  {
    slug: "vizard",
    name: "Vizard",
    site: "https://vizard.ai",
    pricingUrl: "https://vizard.ai/pricing",
    checked: VIZARD_CHECKED,
    metaTitle: t(msg`Free Vizard AI alternative, open source with no credits`),
    metaDescription: t(
      msg`Looking for a free Vizard alternative? Vizard's free plan is 60 credits a month at 720p, Creator $29/mo. Reelsaw is open source: self-host with no credits and no watermark.`,
    ),
    h1: t(msg`Free Vizard AI alternative without the credit meter`),
    intro: [
      t(
        msg`Vizard is a hosted AI clipper with a free tier, scheduled posting and 4K export on paid plans. Reelsaw is the self-hosted route: the same transcribe, pick, reframe, caption pipeline, but as software you own and run.`,
      ),
      t(
        msg`Prices and limits below come from Vizard's public pricing page on the date shown. Where the page did not show a stable number, this page says so instead of guessing.`,
      ),
    ],
    pricing: {
      summary: t(
        msg`A free plan metered in credits (from one credit per upload minute) and three paid tiers that remove the watermark and raise export quality to 4K. The third, Studio, is $800 a month.`,
      ),
      plans: [
        {
          name: t(msg`Free`),
          price: "$0",
          includes: t(
            msg`60 credits a month, videos up to 60 minutes and 1 GB, 720p export up to 10 minutes long, 3-day video storage, 1 social account without scheduling`,
          ),
        },
        {
          name: t(msg`Creator`),
          price: t(msg`$29/mo, or $14.50/mo billed yearly ($174/yr)`),
          includes: t(
            msg`600 to 6,200 credits a month shared between clipping and Vizard Agent (unused credits roll over 2 months), videos up to 10 hours and 30 GB, 4K export, subtitle translation, 100 GB storage, 6 social accounts, scheduled posts, no watermark`,
          ),
        },
        {
          name: t(msg`Business`),
          price: t(msg`$39/mo, or $19.50/mo billed yearly ($234/yr)`),
          includes: t(
            msg`Everything in Creator, invited team members at $10/mo a seat ($5/mo billed yearly), projects shared with visitors, brand kit, 20 social accounts, unlimited storage`,
          ),
        },
        {
          name: t(msg`Studio`),
          price: t(msg`$800/mo, billed monthly only`),
          includes: t(
            msg`10,000 credits a month, Vizard Agent's Ultra model on every project with 4K export and GPU rendering, private invite-only files, 20 social accounts, unlimited storage; inviting team members is listed as coming soon`,
          ),
        },
      ],
      note: t(
        msg`Creator and Business credits start at 600 a month and go up to 6,200 at higher prices; the figures above are their entry prices when checked. Vizard's API page gives the clipping rate as 1 or 1.25 credits a minute depending on the clip model, or 1 a minute plus 10 per clip with its clip_v3 model.`,
      ),
    },
    glance: { openSource: "no", selfHost: "no", local: "no" },
    them: {
      entry: t(msg`$29/mo, or $14.50/mo billed yearly (Creator)`),
      free: t(msg`Yes: 60 credits a month (up to 60 upload minutes), 720p export, 3-day storage`),
      watermark: t(msg`Removed on Creator and up ('No watermark' is listed as a Creator feature)`),
      openSource: t(msg`No`),
      selfHost: t(msg`No, cloud only`),
      local: t(msg`No, the video is uploaded to the vendor`),
      providers: t(msg`Vizard's own models; not configurable`),
      moments: t(msg`Yes`),
      reframe: t(msg`Yes; face tracking is listed on the paid plans only`),
      captions: t(msg`Yes`),
      fillers: notStated,
      dubbing: t(msg`Subtitle translation on paid plans; dubbing not listed`),
      publishing: t(msg`Yes: 1 account on Free without scheduling, 6 on Creator and 20 on Business with scheduling`),
      agents: t(
        msg`Clipping API and an MCP connector (ChatGPT, Codex, Claude, Gemini, Cursor) on every plan, rate-limited by plan from 1 request a minute (10 an hour) on Free to 10 a minute (60 an hour) on Business; Vizard Agent, an AI editing assistant, on every plan (Flash model only on Free)`,
      ),
      cap: t(msg`Credits: 60 a month free, 600 to 6,200 on Creator and Business, 10,000 on Studio; videos up to 60 minutes free, 10 hours paid`),
      accounts: t(msg`Business: invited team members ($10/mo a seat, $5/mo billed yearly), projects shared with visitors, brand kit`),
    },
    betterAt: [
      t(msg`Free plan that works today for 60 credits a month with nothing to install.`),
      t(msg`Vizard Agent: an AI assistant that edits clips from a prompt, inside the product.`),
      t(msg`4K export and scheduled posting to several social accounts on paid plans.`),
      t(msg`Brand kit, invited team members and shared projects for a team that posts a lot.`),
      t(msg`An MCP connector on every plan, Free included: sign in from ChatGPT, Claude, Gemini, Cursor or Codex and clip by chatting.`),
    ],
    pickThem: [
      t(msg`You upload under an hour a month and the free tier covers you.`),
      t(msg`Your team wants a brand kit, shared projects and up to 20 social accounts on one hosted plan.`),
      pickThemNoInstall,
    ],
    pickReelsaw: [
      pickReelsawMeter,
      t(msg`Your sources run past the 60-credit monthly free budget, or one video runs past Free's 60 minutes.`),
      t(msg`You want clips to exist longer than 3 days without paying for storage.`),
      t(msg`You need the video to stay on your hardware.`),
      t(msg`You want full control over which models run, including local ones, and the MCP server and CLI on your own install.`),
    ],
    faqs: [
      {
        q: t(msg`Does Vizard's free plan have a watermark?`),
        a: t(
          msg`The pricing page's plan comparison marks watermark removal as included on Creator and Business and not on Free, which implies the free plan carries one. It also caps free exports at 720p and 10 minutes, with 3-day storage, as of ${{ checked: VIZARD_CHECKED }}.`,
        ),
      },
      {
        q: t(msg`Is there a free alternative to Vizard?`),
        a: t(
          msg`Yes. Reelsaw is open source under the AGPL-3.0: on your own machine it has no credits, no 720p cap, no storage expiry and no watermark. Hosted at app.reelsaw.com it also starts free (first video up to 60 minutes, then 20 minutes a month, with a watermark), and Starter is $12 a month without one.`,
        ),
      },
      {
        q: t(msg`How much does Vizard cost per month?`),
        a: t(
          msg`When checked on ${{ checked: VIZARD_CHECKED }}, Creator was $29 a month or $14.50 a month billed yearly ($174/yr), and Business was $39 a month or $19.50 a month billed yearly ($234/yr), each for 600 credits a month; more credits cost more. Studio, with 10,000 credits, was $800 a month. Verify on vizard.ai before buying.`,
        ),
      },
      {
        q: t(msg`Is Reelsaw harder to set up than Vizard?`),
        a: t(
          msg`Self-hosted Reelsaw needs Docker and about 10 GB of disk; the installer writes a compose file, pulls the image and a language model sized to your RAM, and opens the app. Hosted Reelsaw needs an account, like Vizard.`,
        ),
      },
    ],
    sources: [
      { href: "https://vizard.ai/pricing", label: t(msg`Vizard pricing, checked ${{ checked: VIZARD_CHECKED }}`) },
      { href: "https://vizard.ai/api", label: t(msg`Vizard API and MCP, checked ${{ checked: VIZARD_CHECKED }}`) },
      { href: "https://github.com/osbytes/reelsaw#readme", label: t(msg`Reelsaw README and source`) },
    ],
  },
  {
    slug: "submagic",
    name: "Submagic",
    site: "https://www.submagic.co",
    pricingUrl: "https://www.submagic.co/pricing",
    checked: SUBMAGIC_CHECKED,
    metaTitle: t(msg`Open-source Submagic alternative for long-form clipping`),
    metaDescription: t(
      msg`Reelsaw vs Submagic: a captions-first editor priced per video (from $19/mo) against self-hosted open source that clips hour-long sources with no quota.`,
    ),
    h1: t(msg`Submagic alternative that starts from the long video`),
    intro: [
      t(
        msg`Submagic is a captioning and polishing tool: you bring a short video and it adds captions, zooms, B-roll and sound. Its Iris editor takes a raw take of up to 6 minutes and edits it in the style of a template or a reference reel, then takes changes in a chat. Clipping long sources into shorts (its Magic Clips) is on every paid plan, capped at 5, 15 or 37 long videos a month by plan.`,
      ),
      t(
        msg`Reelsaw starts one step earlier, at the two-hour recording, and ends with captioned vertical clips. If your problem is choosing moments from long videos, that difference matters more than any price.`,
      ),
    ],
    pricing: {
      summary: t(
        msg`Three plans priced per member by videos per month with a cap on each video's length, plus monthly numbers of Iris edits and of long videos for Magic Clips; no free plan, a one-time trial.`,
      ),
      plans: [
        {
          name: t(msg`Starter`),
          price: t(msg`$19/mo, or $12/mo billed yearly`),
          includes: t(
            msg`15 videos a month up to 2 minutes each, 2 Iris edits, Magic Clips on 5 long videos a month up to 3 hours, AI captions, B-roll and audio, text-based trimming, 1080p 30 fps, no watermark`,
          ),
        },
        {
          name: t(msg`Pro`),
          price: t(msg`$39/mo, or $23/mo yearly`),
          includes: t(
            msg`40 videos a month up to 5 minutes, 6 Iris edits, Magic Clips on 15 long videos, 2K export, all caption templates and 3 custom ones, bad-take and silence removal, AI clean audio, eye-contact correction, AI hook titles, publishing and analytics, brand kit`,
          ),
        },
        {
          name: t(msg`Business`),
          price: t(msg`$69/mo, or $41/mo yearly`),
          includes: t(
            msg`100 videos a month up to 30 minutes, 15 Iris edits, Magic Clips on 37 long videos, 4K 60 fps, 30 custom templates, custom vocabulary, priority rendering, 3 social accounts per platform`,
          ),
        },
        { name: t(msg`Custom`), price: t(msg`Contact sales`), includes: t(msg`Usage-based, custom Magic Clips limits, custom API limits, SSO`) },
      ],
      note: t(
        msg`Prices are per member. Each plan also has monthly credits (45, 120 or 300) that uploads and AI features draw on; a Magic Clips run costs 8. The trial is 15 credits once, with a watermark. API minutes are 10 a month on Starter and Pro and 100 on Business, with packs from $57 for 250 minutes.`,
      ),
    },
    glance: { openSource: "no", selfHost: "no", local: "no" },
    them: {
      entry: t(msg`$19/mo, or $12/mo billed yearly (Starter)`),
      free: t(msg`No free plan; a one-time 15-credit trial with a watermark, no card`),
      watermark: t(msg`On the trial; Starter lists no watermark`),
      openSource: t(msg`No`),
      selfHost: t(msg`No, cloud only`),
      local: t(msg`No, the video is uploaded to the vendor`),
      providers: t(msg`Submagic's own models; not configurable`),
      moments: t(msg`Magic Clips: 5, 15 or 37 long videos a month by plan, up to 3 hours each`),
      reframe: t(msg`Iris crops and zooms the shot for vertical, or keeps the original framing`),
      captions: t(msg`Yes, the core product, with animated styles`),
      fillers: t(msg`Bad takes and silences removed on Pro and up, and by Iris edits on every plan`),
      dubbing: notStated,
      publishing: t(msg`Yes on Pro and up; 3 accounts per platform on Business`),
      agents: t(msg`API: 10 minutes a month on Starter and Pro, 100 on Business; packs from 250 minutes for $57/mo`),
      cap: t(msg`15, 40 or 100 videos a month of 2, 5 or 30 minutes; Magic Clips on 5, 15 or 37 long videos`),
      accounts: t(msg`Per-member pricing; 3 social accounts per platform on Business`),
    },
    betterAt: [
      t(msg`Caption design: animated styles, emojis, zooms and auto sound effects on a short you already cut.`),
      t(msg`B-roll and clean-audio passes on the same video.`),
      t(msg`Iris: an editor that copies a template's or a reference reel's editing onto your raw take and takes changes in plain language.`),
      t(msg`Polish on a single short in a few clicks.`),
    ],
    pickThem: [
      t(msg`You already have the short and want it to look like it was edited by hand.`),
      t(msg`You post from the tool and want analytics there too.`),
      t(msg`Your videos are under the plan's per-video length cap.`),
    ],
    pickReelsaw: [
      t(msg`Your input is the full episode, not a finished short.`),
      t(msg`You clip more long videos than Magic Clips allows (37 a month on the top listed plan), or sources over 3 hours.`),
      t(msg`You want zero per-video cost on your own machine, or hosted minutes of source instead of a per-video cap.`),
      t(msg`You want an agent to run the whole thing through MCP.`),
    ],
    faqs: [
      {
        q: t(msg`Does Submagic clip long videos into shorts?`),
        a: t(
          msg`Yes, as Magic Clips, now on every paid plan: 5 long videos a month on Starter, 15 on Pro and 37 on Business, each up to 3 hours, as of ${{ checked: SUBMAGIC_CHECKED }}. Its other limits are videos per month with a maximum length of 2, 5 or 30 minutes.`,
        ),
      },
      {
        q: t(msg`Can Reelsaw do Submagic-style captions?`),
        a: t(
          msg`Reelsaw burns in word-level karaoke captions with AI-picked key words enlarged and coloured, boxed or outlined styles, size and uppercase options, and drag-to-place positions with platform safe zones. Punch-in zooms on the key words are a style toggle, previewed in the editor. You can overlay library or stock B-roll and music. It does not add emojis or auto-inserted matched B-roll.`,
        ),
      },
      {
        q: t(msg`Does either tool watermark the output?`),
        a: t(
          msg`Submagic's trial exports carry a watermark and its paid plans do not. Reelsaw never adds one on your own machine. Hosted Reelsaw watermarks the Free plan only.`,
        ),
      },
    ],
    sources: [
      { href: "https://www.submagic.co/pricing", label: t(msg`Submagic pricing, checked ${{ checked: SUBMAGIC_CHECKED }}`) },
      {
        href: "https://care.submagic.co/en/article/how-much-does-it-cost-to-use-submagic-1xm83pa/",
        label: t(msg`Submagic help: credits, trial and Magic Clips, checked ${{ checked: SUBMAGIC_CHECKED }}`),
      },
      {
        href: "https://care.submagic.co/en/article/what-is-iris-in-submagic-and-how-does-it-edit-your-videos-copy-7aeckl/",
        label: t(msg`Submagic help: what Iris does and its limits, checked ${{ checked: SUBMAGIC_CHECKED }}`),
      },
      { href: "https://github.com/osbytes/reelsaw#readme", label: t(msg`Reelsaw README and source`) },
    ],
  },
  {
    slug: "2short",
    name: "2short.ai",
    site: "https://2short.ai",
    pricingUrl: "https://2short.ai/pricing",
    checked: CHECKED,
    metaTitle: t(msg`Free 2short.ai alternative: 2short pricing vs Reelsaw`),
    metaDescription: t(
      msg`2short.ai pricing: 30 free minutes of analysis a month, then $9.90 to $49.90. Reelsaw is a free, open-source alternative: self-host with no cap and no watermark.`,
    ),
    h1: t(msg`Free 2short.ai alternative with no hours-per-month meter`),
    intro: [
      t(
        msg`2short.ai is one of the cheaper hosted clippers: it meters the minutes of video it analyses and charges by the hour bucket. Reelsaw removes the meter by running on your hardware, so the comparison is mostly about convenience versus control.`,
      ),
    ],
    pricing: {
      summary: t(msg`A free Starter plan and three paid tiers measured in hours of AI analysis per month.`),
      plans: [
        {
          name: t(msg`Starter`),
          price: t(msg`Free`),
          includes: t(msg`30 minutes of AI video analysis a month (one section of the page says 15), view and export generated clips`),
        },
        {
          name: t(msg`Lite`),
          price: t(msg`$9.90/mo`),
          includes: t(msg`5 hours of analysis, 60 minutes of fast server-side exports, imports from Google Drive and public URLs, no ads`),
        },
        { name: t(msg`Pro`), price: t(msg`$19.90/mo`), includes: t(msg`15 hours of analysis, unlimited fast server-side exports`) },
        { name: t(msg`Premium`), price: t(msg`$49.90/mo`), includes: t(msg`50 hours of analysis, priority support, beta features`) },
      ],
      note: t(msg`Yearly prices were not listed. The page says 'goodbye to watermarks' as a general feature without tying it to a plan.`),
    },
    glance: { openSource: "no", selfHost: "no", local: "no" },
    them: {
      entry: t(msg`$9.90/mo (Lite, 5 hours of analysis)`),
      free: t(msg`Yes: 30 minutes of analysis a month`),
      watermark: t(msg`'Say goodbye to watermarks' as a general claim; not stated per plan`),
      openSource: t(msg`No`),
      selfHost: t(msg`No, cloud only`),
      local: t(msg`No, the video is uploaded to the vendor`),
      providers: t(msg`2short's own models; not configurable`),
      moments: t(msg`Yes`),
      reframe: t(msg`Yes`),
      captions: t(msg`Yes`),
      fillers: notStated,
      dubbing: notStated,
      publishing: notStated,
      agents: notStated,
      cap: t(msg`30 minutes, 5, 15 or 50 hours of analysis a month`),
      accounts: notStated,
    },
    betterAt: [
      t(msg`Price for a hobbyist: $9.90 buys five hours of analysis with nothing to install.`),
      t(msg`A free tier that produces usable clips without setup.`),
    ],
    pickThem: [t(msg`You clip a couple of videos a month and want the cheapest hosted option.`), pickThemNoInstall],
    pickReelsaw: [
      pickReelsawMeter,
      t(msg`You process more than 50 hours a month, or in bursts (a back catalogue) that a monthly bucket punishes.`),
      t(msg`You want the source to stay local.`),
      t(msg`You want MCP and CLI access, multi-user accounts and your own choice of models.`),
    ],
    faqs: [
      {
        q: t(msg`Is 2short.ai free?`),
        a: t(
          msg`It has a free Starter plan with 30 minutes of AI analysis a month (the page also mentions 15 minutes in one place) as of ${{ checked: CHECKED }}. Paid plans start at $9.90 a month.`,
        ),
      },
      {
        q: t(msg`Is there a free 2short.ai alternative?`),
        a: t(
          msg`Yes. Reelsaw is open source under the AGPL-3.0: install it on your own machine and it has no hours meter, no plan and no watermark. Its hosted service at app.reelsaw.com also starts free (first video up to 60 minutes, then 20 minutes a month, with a watermark).`,
        ),
      },
      {
        q: t(msg`2short.ai vs Reelsaw: what is the difference?`),
        a: t(
          msg`2short.ai is hosted only and meters hours of analysis a month. Reelsaw runs the same kind of pipeline (transcribe, pick moments, reframe to 9:16, caption) on your own hardware with local or any cloud models, comes with an MCP server, a CLI and multi-user accounts, and is also available hosted, free to start or $12 a month without a watermark.`,
        ),
      },
      {
        q: t(msg`What does Reelsaw cost for 50 hours a month?`),
        a: t(
          msg`Self-hosted: nothing in software. Fully local it costs electricity and time; with cloud transcription you pay that vendor's per-minute price directly, with no Reelsaw markup. Hosted Pro is $59/mo for 750 source minutes (12.5 hours); above that, self-host.`,
        ),
      },
    ],
    sources: [
      { href: "https://2short.ai/pricing", label: t(msg`2short.ai pricing, checked ${{ checked: CHECKED }}`) },
      { href: "https://github.com/osbytes/reelsaw#readme", label: t(msg`Reelsaw README and source`) },
    ],
  },
  {
    slug: "quso-ai",
    name: "quso.ai",
    site: "https://quso.ai",
    pricingUrl: "https://quso.ai/pricing",
    checked: QUSO_CHECKED,
    metaTitle: t(msg`Open-source quso.ai (vidyo.ai) alternative with no credits`),
    metaDescription: t(
      msg`Reelsaw vs quso.ai (formerly vidyo.ai): quso meters credits (75 free a month, from $29/mo); Reelsaw is self-hosted open source, no credits, no watermark.`,
    ),
    h1: t(msg`quso.ai alternative with no credits to count`),
    intro: [
      t(
        msg`quso.ai, formerly vidyo.ai, bundles clipping with a content planner, scheduling to seven platforms and an AI assistant, all metered in credits where one credit is roughly one processed minute. Reelsaw is a narrower, self-hosted tool: it clips, and it does not meter.`,
      ),
    ],
    pricing: {
      summary: t(msg`A free plan and three paid tiers measured in credits a month. Yearly billing costs twelve months at the monthly price.`),
      plans: [
        { name: t(msg`Free`), price: "$0", includes: t(msg`75 credits a month, 720p render, TikTok publishing, 7-day data retention`) },
        { name: t(msg`Lite`), price: t(msg`$29/mo, or $348/yr`), includes: t(msg`100 credits, unlimited 1080p clips, advanced editor, 10 GB storage`) },
        {
          name: t(msg`Essential`),
          price: t(msg`$39/mo, or $468/yr`),
          includes: t(msg`300 credits, scheduling to 7 platforms, AI filler and silence removal, content planner, 25 GB`),
        },
        {
          name: t(msg`Growth`),
          price: t(msg`$49/mo, or $588/yr`),
          includes: t(msg`600 credits, brand kit and templates, AI assistant, social analytics, priority support, 75 GB`),
        },
      ],
      note: t(msg`Free exports are 720p with a quso.ai watermark. Paid plans list 1080p clips and do not mention a watermark.`),
    },
    glance: { openSource: "no", selfHost: "no", local: "no" },
    them: {
      entry: t(msg`$29/mo, or $348/yr (Lite, 100 credits)`),
      free: t(msg`Yes: 75 credits a month at 720p with a watermark, 7-day retention`),
      watermark: t(msg`On the free plan ('720p with a quso.ai watermark'); not listed on paid plans`),
      openSource: t(msg`No`),
      selfHost: t(msg`No, cloud only`),
      local: t(msg`No, the video is uploaded to the vendor`),
      providers: t(msg`quso's own models; not configurable`),
      moments: t(msg`Yes`),
      reframe: t(msg`Yes`),
      captions: t(msg`Yes`),
      fillers: t(msg`AI filler and silence removal on Essential and up`),
      dubbing: notStated,
      publishing: t(msg`Yes: TikTok on Free, 7 platforms with scheduling on Essential and up`),
      agents: t(msg`A quso.ai connector for Claude and ChatGPT on every plan; no public API listed`),
      cap: t(msg`75, 100, 300 or 600 credits a month (about one credit per minute)`),
      accounts: t(msg`Brand kit and templates on Growth`),
    },
    betterAt: [
      t(msg`A content planner, scheduling and analytics in one subscription.`),
      t(msg`Filler and silence removal plus clipping without running anything.`),
      t(msg`A free tier that includes TikTok publishing.`),
    ],
    pickThem: [t(msg`Your workflow is plan, clip, schedule and measure in one tool.`), t(msg`75 to 600 processed minutes a month covers you.`)],
    pickReelsaw: [
      pickReelsawMeter,
      t(msg`You process long sources and the credit-per-minute meter dominates the bill.`),
      t(msg`The video must stay on your hardware.`),
      t(msg`You want filler removal you can audit: every cut is listed with accept and reject, and verified by forced alignment.`),
      t(msg`You want an MCP server and CLI, and your own choice of models.`),
    ],
    faqs: [
      {
        q: t(msg`Is quso.ai the same as vidyo.ai?`),
        a: t(
          msg`Yes, vidyo.ai was renamed quso.ai. Its pricing on ${{ checked: QUSO_CHECKED }} ran from a 75-credit free plan (720p with a quso.ai watermark) to a $49-a-month Growth plan with 600 credits.`,
        ),
      },
      {
        q: t(msg`Does Reelsaw remove filler words like quso.ai?`),
        a: t(
          msg`Yes, for English. Fillers, repetitions and false starts are cut with jump cuts, each located by forced alignment and checked by listening to the seam. Each fix shows inline in the transcript with accept and reject, and your decisions survive re-runs.`,
        ),
      },
    ],
    sources: [
      { href: "https://quso.ai/pricing", label: t(msg`quso.ai pricing, checked ${{ checked: QUSO_CHECKED }}`) },
      { href: "https://github.com/osbytes/reelsaw#readme", label: t(msg`Reelsaw README and source`) },
    ],
  },
  {
    slug: "openshorts",
    name: "OpenShorts",
    site: "https://www.openshorts.app",
    pricingUrl: "https://www.openshorts.app/#/pricing",
    checked: OPENSHORTS_CHECKED,
    metaTitle: t(msg`OpenShorts alternative that runs fully local`),
    metaDescription: t(
      msg`Both are open-source AI clippers with MCP. Reelsaw runs fully local with no API keys or any provider; OpenShorts needs Gemini for layouts and silent videos.`,
    ),
    h1: t(msg`Reelsaw vs OpenShorts: fully local, and any model you want`),
    intro: [
      t(
        msg`Reelsaw exists for two reasons: the whole pipeline should run on your own hardware with no API key, and every model in it should be swappable for any vendor. OpenShorts is the other open-source clipper, and it gets most of the way there: MIT core, Docker Compose, an MCP server, and a local or OpenAI-compatible option for moment picking. Gemini is still required for layout picking and for silent videos, so a key and a Google account stay in the loop for those steps.`,
      ),
      t(
        msg`OpenShorts is wider: dubbing, AI UGC videos, a YouTube studio, and Autopilot for every new upload on a YouTube channel. Reelsaw is deeper on the thing both tools are for, turning long video into good clips: how moments are ranked, how filler cuts are verified, what the editor can override, and how a shared install runs. Both sell a hosted version at the same monthly prices (Free, then $12, $29 and $59 a month, metered in minutes of source video), with different allowances. If the core capability and control over it are what you are choosing on, Reelsaw is the stronger pick; the rest of this page shows why, and where OpenShorts wins instead.`,
      ),
    ],
    pricing: {
      summary: t(msg`Both are free to self-host, and both sell a hosted version at the same four monthly price points, metered in minutes of source video.`),
      plans: [
        {
          name: t(msg`Reelsaw self-hosted`),
          price: "$0",
          includes: t(
            msg`AGPL-3.0, no keys needed. Docker, about 10 GB disk, 8 GB RAM with a hosted provider, more for a local language model (the installer picks one by RAM)`,
          ),
        },
        {
          name: t(msg`Reelsaw hosted (app.reelsaw.com)`),
          price: t(msg`Free, then $12, $29 or $59/mo`),
          includes: t(
            msg`Free: first video up to 60 minutes, then 20 minutes a month, with a watermark. Starter $12: 100 minutes. Creator $29: 300 minutes. Pro $59: 750 minutes and the top of the queue. Paid plans start jobs ahead of Free. No watermark on paid plans; yearly is two months free`,
          ),
        },
        {
          name: t(msg`OpenShorts self-hosted`),
          price: t(msg`$0, plus a Gemini key for layout and silent video`),
          includes: t(
            msg`MIT core; the cloud/ directory is source-available under a commercial licence. Docker, 8 GB+ RAM; about 5 to 8 minutes per 8-minute video on CPU, about a minute with an NVIDIA GPU. Moment picking can use a local OpenAI-compatible server.`,
          ),
        },
        {
          name: t(msg`OpenShorts Cloud`),
          price: t(msg`Free, then $12, $29 or $59/mo`),
          includes: t(
            msg`Free: first video up to 30 minutes, then 20 minutes a month, with a watermark, the 2 to 4 best clips of each video (the first 2 downloadable) kept 7 days. Starter $12, monthly only: 150 minutes. Creator $29, or $14/mo billed yearly ($168): 300 minutes. Pro $59, or $49/mo billed yearly ($590): 750 minutes and a priority queue. Paid plans: no watermark, unused minutes roll over, up to 15 clips a video, auto-posting, Autopilot and a brand kit; Gemini key included. A one-off 60-minute pack is $9`,
          ),
        },
      ],
      note: t(
        msg`The monthly prices match; the allowances differ. Reelsaw gives a longer free first video (60 minutes against 30) and two months free on yearly billing; OpenShorts gives more Starter minutes (150 against 100), rolls unused minutes over, and discounts yearly Creator and Pro further.`,
      ),
    },
    glance: { openSource: "yes", selfHost: "yes", local: "partly" },
    them: {
      local: t(
        msg`Partly. Moment picking can use a local OpenAI-compatible server, but Gemini is still needed for layout picking and silent videos, so a Google API key stays required`,
      ),
      providers: t(
        msg`Gemini by default for picking, layout, scripts and thumbnails; any OpenAI-compatible server for moment picking only, and optional xAI routing for clips, titles and text. Transcription is faster-whisper (or Parakeet) in-process; dubbing needs ElevenLabs`,
      ),
      entry: t(msg`$0 self-hosted (Gemini still needed for layout picking and silent videos); hosted Free, then $12, $29 or $59/mo`),
      free: t(
        msg`Self-hosted: everything. Cloud: first video up to 30 minutes, then 20 minutes a month, with a watermark, 2 to 4 clips a video and the first 2 downloadable`,
      ),
      watermark: t(msg`None self-hosted; on the free cloud plan`),
      openSource: t(msg`MIT core; cloud/ directory under a commercial licence. Python and FastAPI, React frontend`),
      selfHost: t(msg`Yes, Docker Compose; optional CUDA override`),
      moments: t(msg`Gemini (or a local OpenAI-compatible model) picks 3 to 15 moments per video in one pass`),
      reframe: t(msg`Yes: MediaPipe and YOLOv8; track, general, split and screencast modes, one layout picked per video by Gemini`),
      captions: t(msg`Yes: faster-whisper word-level subtitles, hook overlays, AI FFmpeg effects`),
      fillers: t(msg`Not listed`),
      dubbing: t(msg`Yes: ElevenLabs, 30+ languages, your own key`),
      publishing: t(
        msg`Yes, through Upload-Post: TikTok, Instagram, YouTube, Facebook, LinkedIn, Threads and Bluesky, with scheduling; Autopilot clips new YouTube uploads and schedules the best clips (paid Cloud plans); YouTube title and thumbnail studio`,
      ),
      agents: t(msg`MCP server (the hosted one signs in with OAuth as a Claude or ChatGPT connector), REST API with webhooks, CLI, agent skill`),
      cap: t(msg`None self-hosted; metered on Cloud`),
      accounts: t(msg`Hosted accounts with API keys; self-hosted dashboard`),
    },
    betterAt: [
      t(
        msg`Breadth beyond clipping: voice dubbing, AI UGC videos with lip-synced actors, a YouTube title and thumbnail studio, and Autopilot, which clips each new upload on a YouTube channel and schedules the best clips.`,
      ),
      t(msg`An optional Parakeet transcription backend (NVIDIA NeMo), about twice as fast as Whisper on the same card.`),
      t(msg`A larger community: about 10.6k GitHub stars when checked.`),
    ],
    pickThem: [
      t(msg`You want dubbing, UGC generation or hands-off clipping of every new YouTube upload from the same tool.`),
      t(msg`You prefer a Python stack to extend.`),
    ],
    pickReelsaw: [
      t(
        msg`No API key, ever: the one-command installer sets up Ollama and a local Whisper, and alignment and face detection run on-device. OpenShorts can pick moments locally; Gemini is still required for layout picking and silent videos.`,
      ),
      t(
        msg`Any provider for any model, separately: transcription from Deepgram and selection from Anthropic, or everything from one OpenAI-compatible server, switched at runtime by an admin without a restart.`,
      ),
      t(
        msg`Selection you can audit: every candidate is scored as the median of several samples, the top picks are compared pairwise with positions swapped to cancel judge bias, a separate judge model can do the scoring, and the rubric breakdown is one click away. OpenShorts asks Gemini for 3 to 15 moments in one pass.`,
      ),
      t(
        msg`Filler, repetition and false-start cuts located by forced alignment and checked by listening to the seam, each one reviewable. OpenShorts does not list this.`,
      ),
      t(
        msg`Framing decided per segment, not per video: face, split, stack and fit can change inside one clip at scene cuts, with active-speaker following, and any section can be overridden in the editor.`,
      ),
      t(
        msg`A real editor: multi-lane timeline, frame-accurate trims, layout sections, layers, freeze-frame banners, layer templates, fades and crossfades, intros and outros, undo.`,
      ),
      t(msg`Built for more than one person: accounts, admin approval, per-user quotas, usage, and pg-boss jobs that resume after a crash.`),
      t(
        msg`AGPL-3.0, so a hosted fork has to share its changes; Reelsaw's own hosted service runs the public code with the billing module as the only addition.`,
      ),
    ],
    faqs: [
      {
        q: t(msg`Can OpenShorts run fully offline without any API key?`),
        a: t(
          msg`Not according to its README on ${{ checked: OPENSHORTS_CHECKED }}: moment picking can use a local OpenAI-compatible server, but Gemini is still needed for layout picking and for silent videos. Reelsaw runs the whole pipeline locally with Ollama and a local Whisper, which is what its installer sets up by default.`,
        ),
      },
      {
        q: t(msg`Can I use Anthropic, OpenAI or Groq with each tool?`),
        a: t(
          msg`Reelsaw: yes, each of the language, transcription and alignment models is a provider:model string, so you can mix vendors or go fully local, and admins can change them at runtime. OpenShorts: an OpenAI-compatible server can replace Gemini for moment picking; the other Gemini-backed steps stay on Gemini.`,
        ),
      },
      {
        q: t(msg`Which one picks better clips?`),
        a: t(
          msg`Reelsaw does more work to find out: chunking at pauses with overlap so long videos do not lose their middle, rubric scores as a median of several samples, pairwise comparison of the top ten with swapped positions, an optional separate judge model, and a run-relative gate instead of a fixed count. OpenShorts asks Gemini for 3 to 15 moments in one pass. Neither project publishes a head-to-head benchmark, so try both on your own video.`,
        ),
      },
      {
        q: t(msg`Which is more open: MIT or AGPL-3.0?`),
        a: t(
          msg`MIT lets anyone, including a company, take the code private and sell it as a service. AGPL-3.0 allows everything MIT allows except that: if you run a modified Reelsaw for other people, you must publish your changes. OpenShorts' core is MIT and its cloud directory is under a separate commercial licence; all of Reelsaw is AGPL-3.0.`,
        ),
      },
      {
        q: t(msg`Do both use an NVIDIA GPU?`),
        a: t(
          msg`Yes, and for the same three jobs. OpenShorts builds one image with a GPU flag: faster-whisper on CUDA, NVENC encoding, and its detection models. Reelsaw adds a Compose override (docker-compose.gpu.yml) that hands the card to the Speaches container (faster-whisper on CUDA with large-v3), to Ollama when it runs in a container, and to the app, whose ffmpeg then encodes with NVENC; its face, text and alignment models stay on the CPU by default because they are small enough that the GPU did not measure faster. Neither runs CUDA inside Docker on a Mac; there, Reelsaw's installer runs Ollama natively on Metal.`,
        ),
      },
      {
        q: t(msg`Do both have MCP servers?`),
        a: t(
          msg`Yes. Both can be driven from Claude Code, Claude Desktop, Cursor or a script. OpenShorts also has a REST API with webhooks and a pip-installable CLI; its hosted MCP server also signs in with OAuth as a Claude or ChatGPT connector. Reelsaw's CLI is an operator tool inside the container, and its MCP server can use OAuth too, so claude.ai connectors sign in through the browser.`,
        ),
      },
    ],
    sources: [
      {
        href: "https://github.com/mutonby/openshorts",
        label: t(msg`OpenShorts README, checked ${{ checked: OPENSHORTS_CHECKED }} (Gemini requirement, providers, hardware, features)`),
      },
      { href: "https://www.openshorts.app/#/pricing", label: t(msg`OpenShorts hosted pricing, checked ${{ checked: OPENSHORTS_CHECKED }}`) },
      { href: "/pricing", label: t(msg`Reelsaw hosted pricing`) },
      { href: "https://github.com/osbytes/reelsaw#readme", label: t(msg`Reelsaw README and source`) },
    ],
  },
];

export const competitorBySlug = (slug: string) => COMPETITORS.find((c) => c.slug === slug);
