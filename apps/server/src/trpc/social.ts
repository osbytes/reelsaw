/**
 * Social posting (docs/SOCIAL.md): the procedures behind Settings → Connected accounts and a clip's "Post…". The
 * `post_clip` MCP tool calls these through the router; `reelsaw social` calls the same services.
 */
import { z } from "zod";
import { postClipInputSchema, socialPlatformSchema, SOCIAL_POST_STATUSES } from "@reelsaw/shared";
import { router, protectedProcedure } from "./context.js";
import { disconnectAccount, listAccounts, platformsView, startConnect } from "../social/accounts.js";
import { cancelPost, listPosts, POST_LIST_MAX, postClip, postsOfClips, retryPost } from "../social/posts.js";

const id = z.string().min(1).max(100);

export const socialRouter = router({
  /** Every platform, whether this server offers it, and the connected accounts. */
  overview: protectedProcedure.query(async ({ ctx }) => ({
    platforms: platformsView(ctx.svc.config),
    accounts: await listAccounts(ctx.svc, ctx.user.id),
  })),
  /** The platform's sign-in URL to open in this browser; it comes back to /api/social/callback/<platform>. */
  connect: protectedProcedure
    .input(z.object({ platform: socialPlatformSchema, returnTo: z.string().max(500).optional() }))
    .mutation(({ ctx, input }) => startConnect(ctx.svc, ctx.user.id, input.platform, input.returnTo)),
  disconnect: protectedProcedure.input(z.object({ accountId: id })).mutation(({ ctx, input }) => disconnectAccount(ctx.svc, ctx.user.id, input.accountId)),
  post: protectedProcedure.input(postClipInputSchema).mutation(({ ctx, input }) => postClip(ctx.svc, ctx.user.id, input)),
  cancel: protectedProcedure.input(z.object({ postId: id })).mutation(({ ctx, input }) => cancelPost(ctx.svc, ctx.user.id, input.postId)),
  retry: protectedProcedure.input(z.object({ postId: id })).mutation(({ ctx, input }) => retryPost(ctx.svc, ctx.user.id, input.postId)),
  /** One clip's posts, or a project's (bounded); for the account-wide log use `posts`. */
  clipPosts: protectedProcedure
    .input(z.object({ clipIds: z.array(id).min(1).max(100) }))
    .query(({ ctx, input }) => postsOfClips(ctx.svc, ctx.user.id, input.clipIds)),
  posts: protectedProcedure
    .input(
      z.object({
        clipId: id.optional(),
        projectId: id.optional(),
        status: z.enum(SOCIAL_POST_STATUSES).optional(),
        cursor: z.string().max(200).optional(),
        limit: z.number().int().min(1).max(POST_LIST_MAX).default(50),
      }),
    )
    .query(({ ctx, input }) => listPosts(ctx.svc, ctx.user.id, input)),
});
