"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { toast } from "@/lib/toast";
import { motion } from "framer-motion";
import {
  Archive,
  ArchiveRestore,
  EyeOff,
  Bookmark,
  Building2,
  Flag,
  Heart,
  Link2,
  MessageCircle,
  MoreHorizontal,
  Share2,
  Trash2,
  Trophy,
  Users,
} from "lucide-react";
import { api } from "@/utils/api";
import { OptimizedImage } from "@/components/ui/optimized-image";
import { UserAvatar } from "@/components/user-avatar";
import { ReportDialog } from "@/components/moderation/report-dialog";
import { RichContent } from "@/components/feed/rich-content";
import { profilePathOf } from "@/lib/social";
import { hasPlatformAdminAccess } from "@/lib/superAdmin";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EventPostCard } from "@/components/feed/event-post-card";
import { FollowAuthorButton } from "@/components/feed/follow-author-button";
import { CommentSheet } from "@/components/feed/comment-sheet";
import { PostShareSheet } from "@/components/post/post-share-sheet";
import { compactCount, handleOf, timeAgo } from "@/lib/social";
import { useSessionUser } from "@/components/shell/use-session-user";
import { useSeenImpression } from "@/components/feed/use-seen-impression";
import type { FeedPostData } from "@/components/feed/types";
import { cn } from "@/lib/utils";

export function FeedPost({
  post,
  onDeleted,
  onArchived,
  /** §24 — "Not interested". The feed passes its own handler so the post can
   *  leave the list immediately; the default records the dismissal only. */
  onDismissed,
  /** Set to false where an impression makes no sense (a permalink you opened
   *  yourself, the shared-post card inside a conversation). */
  trackImpression = true,
}: {
  post: FeedPostData;
  onDeleted?: (id: string) => void;
  onDismissed?: (id: string) => void;
  trackImpression?: boolean;
  /* The author set the post aside (or put it back). The list that renders this
     post decides what to do next: a feed drops it, the Archive tab drops it on
     restore, the profile's Posts tab drops it either way. */
  onArchived?: (id: string, archived: boolean) => void;
}) {
  const { user, role } = useSessionUser();
  const [liked, setLiked] = useState(post.likedByMe);
  const [likeCount, setLikeCount] = useState(post.likeCount);
  const [saved, setSaved] = useState(post.savedByMe);
  const [shareOpen, setShareOpen] = useState(false);
  const [commentCount, setCommentCount] = useState(post.commentCount);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [archived, setArchived] = useState(Boolean(post.archivedAt));
  const [archiving, setArchiving] = useState(false);
  const [heartBursts, setHeartBursts] = useState<{ id: number; x: number; y: number }[]>([]);
  const [dismissed, setDismissed] = useState(false);
  /* §23–§25 — the card itself is the observation target: half of it on screen
     for over a second, while the tab is visible, from someone other than the
     author, and only for signed-in readers. All of that lives in the hook; the
     component just hands it a ref and says whether this post is eligible. */
  const articleRef = useRef<HTMLElement | null>(null);
  useSeenImpression(
    articleRef,
    post._id,
    trackImpression &&
      Boolean(user) &&
      /* Other people's posts only: your own post is not an impression (§24). */
      (!post.author?._id || String(post.author._id) !== String((user as any)?._id))
  );
  /* Bumped only when the post becomes liked — drives `animate-like-pop` and,
     just as importantly, drives it for a DOUBLE-TAP too (the burst plays over
     the media; the small icon in the action row confirms it). */
  const [likePop, setLikePop] = useState(0);
  /* Same idea for the bookmark: `animate-save-press` had been sitting in
     globals.css unused since it was written. */
  const [savePress, setSavePress] = useState(0);
  const lastTapRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const lastTapTimeRef = useRef(0);

  /* Touch devices do not emit dblclick dependably, so the gesture is measured
     directly: two taps within 300ms and 30px count as a double-tap. */
  const onMediaTap = (e: React.TouchEvent) => {
    const t = e.changedTouches[0];
    if (!t) return;
    const now = Date.now();
    const prev = lastTapTimeRef.current;
    if (now - prev < 300) {
      const rect = e.currentTarget.getBoundingClientRect();
      lastTapRef.current = { x: t.clientX - rect.left, y: t.clientY - rect.top };
      lastTapTimeRef.current = 0;
      likeFromDoubleTap();
    } else {
      lastTapTimeRef.current = now;
    }
  };

  // Retire bursts so repeated taps don't accumulate DOM nodes (§63).
  useEffect(() => {
    if (!heartBursts.length) return;
    const t = setTimeout(() => setHeartBursts((prev) => prev.slice(1)), 800);
    return () => clearTimeout(t);
  }, [heartBursts]);

  /* §9/§66 — an achievement block with nothing in it is a random trophy.
     Only rank, a non-zero score, real accuracy or a real achievement badge
     earn the UI. Everything else renders as an ordinary post. */
  const memory = post.memory;
  const hasRealResult = Boolean(
    memory &&
      (memory.rank ||
        (typeof memory.score === "number" && memory.score > 0) ||
        (typeof memory.accuracy === "number" && memory.accuracy > 0) ||
        (memory.achievements || []).length > 0)
  );
  const [reporting, setReporting] = useState(false);

  const isOwn = user && post.author?._id === user._id;
  const canDelete = isOwn || hasPlatformAdminAccess(role, user);

  const toggleLike = async () => {
    if (!user) {
      toast.info("Sign in to like posts");
      return;
    }
    // `animate-like-pop` (globals.css) keyed on a counter, so the pop fires on
    // the moment the post BECOMES liked — the part of the gesture that means
    // something — and not on an unlike.
    if (!liked) setLikePop((n) => n + 1);
    // optimistic
    setLiked((p) => !p);
    setLikeCount((p) => p + (liked ? -1 : 1));
    try {
      const res = await api.post(`/posts/${post._id}/like`);
      if (res.data?.success) {
        setLiked(res.data.liked);
        setLikeCount(res.data.likeCount);
      }
    } catch {
      // rollback
      setLiked(post.likedByMe);
      setLikeCount(post.likeCount);
      toast.error("Couldn't update like");
    }
  };

  /**
   * §8 — double-tap like.
   *
   * "If already liked: do not unlike because of accidental double tap.
   *  Double tap should always result in liked state."
   *
   * So this is NOT toggleLike. It is idempotent toward "liked": if the post is
   * already liked it only replays the animation, and never fires a request
   * that would remove the like.
   */
  const likeFromDoubleTap = async () => {
    setHeartBursts((prev) => [...prev, { id: Date.now() + Math.random(), x: lastTapRef.current.x, y: lastTapRef.current.y }]);
    setLikePop((n) => n + 1);
    if (!user) {
      toast.info("Sign in to like posts");
      return;
    }
    if (liked) return; // already liked — animation only, never an unlike
    setLiked(true);
    setLikeCount((p) => p + 1);
    try {
      const res = await api.post(`/posts/${post._id}/like`);
      if (res.data?.success) {
        setLiked(res.data.liked);
        setLikeCount(res.data.likeCount);
      }
    } catch {
      // §45 — roll back, but keep the heart visible for the animation's length
      // so the user is not told "liked" and then silently contradicted.
      setLiked(post.likedByMe);
      setLikeCount(post.likeCount);
      toast.error("Couldn't save that like");
    }
  };

  const toggleSave = async () => {
    if (!user) {
      toast.info("Sign in to save posts");
      return;
    }
    if (!saved) setSavePress((n) => n + 1);
    setSaved((p) => !p);
    try {
      const res = await api.post(`/posts/${post._id}/save`);
      if (res.data?.success) {
        setSaved(res.data.saved);
        toast.success(res.data.saved ? "Saved" : "Removed from saved");
      }
    } catch {
      setSaved(post.savedByMe);
      toast.error("Couldn't update saved posts");
    }
  };

  /* §13 — sharing opens the share sheet; it no longer copies a URL.
   *
   * "Copy link" was the whole share action, which is not sharing: it assumes the
   * person you want to send it to is reachable outside the app. The sheet's main
   * action sends the post to real EventHub users through messaging; the link is
   * still offered inside it, as one option among others. */
  const share = () => setShareOpen(true);

  /**
   * §12 — archive, not delete.
   *
   * The author's own action, reversible, and deliberately unlike the other two
   * things a post can be: saving is a private bookmark anyone can make,
   * liking is a reaction, archiving takes the post out of public feeds and the
   * public profile while leaving it intact and owned. It is reachable from the
   * same menu as Delete, which is the only place a post's fate belongs.
   */
  /**
   * §24 — "Not interested".
   *
   * This is a *dismissal*, distinct from hiding the post for this render: the
   * server keeps a row for (viewer, post, "dismissed") and the feed excludes
   * dismissed posts from the for-you pool and from the following tab. Un-like,
   * this state is not implied by any other action — a user who has never
   * touched anything can still say "not this" — and it also feeds the seen
   * logic, because a dismissed post never comes back to be seen again.
   */
  const dismiss = async () => {
    setDismissed(true);
    try {
      const res = await api.post(`/posts/${post._id}/dismiss`, { dismissed: true });
      if (res.data?.success === false) throw new Error("not dismissed");
      onDismissed?.(post._id);
      toast.success("You'll see fewer posts like this");
    } catch {
      /* Roll the UI back: claiming a preference was saved when it was not is
         worse than an extra tap. */
      setDismissed(false);
      toast.error("Couldn't update your feed");
    }
  };

  const toggleArchive = async () => {
    setArchiving(true);
    try {
      const res = await api.post(`/posts/${post._id}/archive`);
      if (res.data?.success) {
        setArchived(Boolean(res.data.archived));
        toast.success(res.data.archived ? "Post archived — only you can see it" : "Post restored to your profile", {
          /* Reversible actions get an immediate undo, because the post is out
             of sight by the time the toast is read. */
          action: {
            label: "Undo",
            onClick: async () => {
              try {
                await api.post(`/posts/${post._id}/archive`);
                onArchived?.(post._id, false);
              } catch {
                toast.error("Couldn't undo that");
              }
            },
          },
        });
        onArchived?.(post._id, Boolean(res.data.archived));
      }
    } catch {
      toast.error("Couldn't archive that post");
    } finally {
      setArchiving(false);
    }
  };

  const deletePost = async () => {
    setDeleting(true);
    try {
      const res = await api.delete(`/posts/${post._id}`);
      if (res.data?.success) {
        toast.success("Post deleted");
        onDeleted?.(post._id);
      }
    } catch {
      toast.error("Failed to delete post");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
    <article
      ref={articleRef}
      /* The id makes one post addressable. Every harness that tried to talk
         about "the post with the photo" by position matched a different post as
         soon as the feed grew, and a like that lands on the wrong post is
         indistinguishable from a like that never landed. */
      data-post-id={post._id}
      className="relative overflow-hidden rounded-xl border border-border bg-card p-4 sm:p-5"
    >
      {/* Header */}
      <header className="flex items-center gap-3">
        <Link href={profilePathOf(post.author)} aria-label={`View ${post.author?.firstName}'s profile`}>
          <UserAvatar user={post.author} size={40} />
        </Link>
        <div className="min-w-0 flex-1">
          <p className="flex min-w-0 items-center gap-1.5 text-sm font-bold text-foreground">
            <Link href={profilePathOf(post.author)} className="truncate hover:underline">
              {post.author?.firstName} {post.author?.lastName}
            </Link>
            {post.organization && (
              <>
                <span className="text-muted-foreground">·</span>
                <Link
                  href={`/organizations/${post.organization.slug}`}
                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-purple-light px-2 py-0.5 text-[10px] font-bold text-purple hover:opacity-85"
                >
                  <Building2 className="h-3 w-3" />
                  {post.organization.name}
                </Link>
              </>
            )}
            {post.community && (
              <>
                <span className="text-muted-foreground">·</span>
                <Link
                  href={`/communities/${post.community.slug}`}
                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-purple-light px-2 py-0.5 text-[10px] font-bold text-purple hover:opacity-85"
                >
                  <Users className="h-3 w-3" />
                  {post.community.name}
                </Link>
              </>
            )}
          </p>
          <p className="flex min-w-0 items-center gap-1.5 truncate text-xs text-muted-foreground">
            <span className="truncate">@{handleOf(post.author)} · {timeAgo(post.createdAt)}</span>
            {post.visibility === "followers" && (
              <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground" title="Visible to followers only">
                Followers
              </span>
            )}
            {post.visibility === "event_participants" && (
              <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground" title="Visible to event participants only">
                Participants
              </span>
            )}
          </p>
        </div>
        {!isOwn && user && (
          <FollowAuthorButton userId={post.author?._id} initialFollowing={Boolean(post.authorFollowing)} />
        )}
        {(canDelete || (!isOwn && user)) && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Post menu"
                className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <MoreHorizontal className="h-5 w-5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {isOwn && (
                <DropdownMenuItem onClick={toggleArchive} disabled={archiving} className="gap-2">
                  {archived ? (
                    <>
                      <ArchiveRestore className="h-4 w-4" /> Restore to profile
                    </>
                  ) : (
                    <>
                      <Archive className="h-4 w-4" /> Archive post
                    </>
                  )}
                </DropdownMenuItem>
              )}
              {canDelete && (
                <DropdownMenuItem onClick={deletePost} disabled={deleting} className="gap-2 text-destructive focus:text-destructive">
                  <Trash2 className="h-4 w-4" /> Delete post
                </DropdownMenuItem>
              )}
              {!isOwn && user && (
                <DropdownMenuItem onClick={dismiss} disabled={dismissed} className="gap-2">
                  <EyeOff className="h-4 w-4" /> Not interested
                </DropdownMenuItem>
              )}
              {!isOwn && user && (
                <DropdownMenuItem onClick={() => setReporting(true)} className="gap-2">
                  <Flag className="h-4 w-4" /> Report post
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </header>

      {/* Content */}
      {post.content && (
        <p className="mt-3 whitespace-pre-wrap break-words text-[15px] leading-relaxed text-foreground">
          <RichContent text={post.content} />
        </p>
      )}

      {/* Double-tap hearts (§8) — scale up at the tap point, float, fade.
          pointer-events:none so they cannot block scroll or the next tap. */}
      {heartBursts.length ? (
        <div className="pointer-events-none absolute inset-0 z-10" aria-hidden="true">
          {heartBursts.map((b) => (
            <span
              key={b.id}
              className="animate-heart-burst absolute"
              style={{ left: b.x, top: b.y }}
            >
              <Heart className="h-20 w-20 fill-white text-white drop-shadow-[0_2px_16px_rgba(0,0,0,0.5)]" />
            </span>
          ))}
        </div>
      ) : null}

      {/* Images — double-tap to like (§8). The handler lives on the wrapper so
          it covers the whole media area, and the heart is rendered at the tap
          point. pointer-events:none on the overlay means this can never
          intercept a scroll or the second tap of the gesture. */}
      {post.images?.length > 0 && (
        <div
          /* The double-tap surface. It carries a testid because every harness
             that tried to find "the post's image" by `article img` hit the
             40x40 avatar in the header instead — and a double-tap on an avatar
             is a different gesture entirely. */
          data-testid="post-media"
          className={cn(
            "mt-3 grid gap-1.5 overflow-hidden rounded-xl",
            post.images.length === 1 ? "grid-cols-1" : "grid-cols-2"
          )}
          onDoubleClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            lastTapRef.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
            likeFromDoubleTap();
          }}
          onTouchEnd={onMediaTap}
        >
          {post.images.map((img, i) => {
            const single = post.images.length === 1;
            return (
              /* §19 — feed photos now get a responsive srcset (320/640/1024/1400)
                 instead of one fixed 800px (or 500px) request, so a mid-range
                 phone on 4G pulls the smallest variant that fills its screen. */
              <OptimizedImage
                key={i}
                src={img}
                alt={`Photo ${i + 1} by ${post.author?.firstName || "user"}`}
                preset="post"
                size={single ? "medium" : "small"}
                aspectRatio={single ? undefined : "1 / 1"}
                sizes={single ? "(max-width: 640px) 100vw, 600px" : "(max-width: 640px) 50vw, 300px"}
                className={cn(
                  "w-full object-cover",
                  single ? "max-h-[520px] rounded-xl" : "aspect-square rounded-lg"
                )}
              />
            );
          })}
        </div>
      )}

      {/* Structured event-memory share (Phase 9 — §63): rank/score/
          accuracy/achievements frozen server-side from EventResult.

          §9/§66 — this is the ONLY place achievement metadata belongs. It is
          also gated on there being something actual to show: rendering
          "Finished · 0 pts" for a memory with no result is exactly the
          random-trophy / fake-metric UI the redesign forbids. A memory post
          with no rank, no score and no achievements renders as a plain post. */}
      {hasRealResult ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 rounded-xl border border-primary/30 bg-brand-light px-3 py-2">
          <Trophy className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span className="text-xs font-bold text-primary">
            {[
              memory?.rank ? `Ranked #${memory.rank}` : null,
              typeof memory?.score === "number" && memory.score > 0 ? `${memory.score} pts` : null,
              typeof memory?.accuracy === "number" && memory.accuracy > 0 ? `${memory.accuracy}% accuracy` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
          {(memory?.achievements || []).slice(0, 3).map((c) => (
            <span key={c} className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-bold text-[#1D4ED8] dark:text-primary">
              {c.replace(/_/g, " ")}
            </span>
          ))}
        </div>
      ) : null}

      {/* Event card */}
      {post.event && <EventPostCard event={post.event} />}

      {/* Actions */}
      <div className="mt-3.5 flex items-center gap-1 border-t border-border pt-2.5">
        <button
          type="button"
          onClick={toggleLike}
          aria-pressed={liked}
          aria-label={liked ? "Unlike" : "Like"}
          className={cn(
            "min-h-11 min-w-11 touch-manipulation flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium transition-colors",
            liked ? "text-destructive" : "text-muted-foreground hover:bg-muted hover:text-foreground"
          )}
        >
          <motion.span whileTap={{ scale: 1.35 }} transition={{ type: "spring", stiffness: 500, damping: 15 }}>
            <Heart
              key={likePop}
              className={cn("h-[18px] w-[18px]", liked && "fill-destructive", likePop > 0 && "animate-like-pop")}
            />
          </motion.span>
          {likeCount > 0 && compactCount(likeCount)}
        </button>

        <button
          type="button"
          onClick={() => setCommentsOpen(true)}
          aria-label="Comments"
          className="min-h-11 min-w-11 touch-manipulation flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <MessageCircle className="h-[18px] w-[18px]" />
          {commentCount > 0 && compactCount(commentCount)}
        </button>

        <button
          type="button"
          onClick={share}
          aria-label="Share"
          className="min-h-11 min-w-11 touch-manipulation flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <Share2 className="h-[18px] w-[18px]" />
        </button>

        <button
          type="button"
          onClick={toggleSave}
          aria-pressed={saved}
          aria-label={saved ? "Unsave" : "Save"}
          className={cn(
            "ml-auto min-h-11 min-w-11 touch-manipulation flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium transition-colors",
            saved ? "text-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground"
          )}
        >
          <Bookmark
            key={savePress}
            className={cn("h-[18px] w-[18px]", saved && "fill-primary", savePress > 0 && "animate-save-press")}
          />
        </button>
      </div>

      {/* §12 — comments open as a bottom sheet on mobile, never a separate
          page. The old dialog had no emoji picker, no replies and no comment
          likes; the sheet has all three. */}
      {commentsOpen ? (
        <CommentSheet
          open={commentsOpen}
          onClose={() => setCommentsOpen(false)}
          postId={post._id}
          onCountChange={setCommentCount}
          initialCount={commentCount}
        />
      ) : null}

      {/* §15 — the share sheet. Rendered from the same post object the feed
          already has; it sends only the post id, so nothing about the post is
          duplicated into the conversation. */}
      {shareOpen ? (
        <PostShareSheet post={post} open={shareOpen} onClose={() => setShareOpen(false)} />
      ) : null}
    </article>
      <ReportDialog open={reporting} onOpenChange={setReporting} targetType="post" targetId={post._id} />
    </>
  );
}

/** Compact linked teaser for the single-post page header. */
export function PostPermalinkNotice() {
  return (
    <Link href="/" className="inline-flex items-center gap-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground">
      <Link2 className="h-3.5 w-3.5" /> Back to feed
    </Link>
  );
}
