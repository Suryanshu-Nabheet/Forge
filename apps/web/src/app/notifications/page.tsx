"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  ArrowRight, Bell, CheckCheck, Clock3, GitBranch, GitMerge, GitPullRequest,
  ShieldCheck, Tag, Wrench, X,
} from "lucide-react";

interface Notification {
  id: number;
  type: string;
  repo: string;
  actor: string | null;
  createdAt: string | null;
  unread: boolean;
  data: Record<string, unknown>;
}

type ReviewRequest = { repo: string; number: number; title: string; source: string };

const TYPE_LABELS: Record<string, string> = {
  pr_opened: "opened a pull request",
  pr_merged: "merged a pull request",
  pr_closed: "closed a pull request",
  pr_reopened: "reopened a pull request",
  pr_approved: "approved a pull request",
  release_published: "published a release",
  pr_changes_requested: "requested changes on a pull request",
  review_requested: "requested a review",
  intent_created: "created an intent",
  intent_scaffolded: "started work on an intent",
  intent_closed: "closed an intent",
  intent_reopened: "reopened an intent",
  branch_deleted: "deleted a branch",
};

export default function NotificationsPage() {
  const router = useRouter();
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [needsReview, setNeedsReview] = useState<ReviewRequest[]>([]);
  const [needsReviewCount, setNeedsReviewCount] = useState(0);
  const [hasMoreReview, setHasMoreReview] = useState(false);
  const [reviewNextCursor, setReviewNextCursor] = useState<string | null>(null);
  const [loadingOlderReview, setLoadingOlderReview] = useState(false);
  const [loadOlderReviewError, setLoadOlderReviewError] = useState<string | null>(null);
  const [reviewPaginationAnnouncement, setReviewPaginationAnnouncement] = useState("");
  const [unread, setUnread] = useState(0);
  const [unreadActivity, setUnreadActivity] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadOlderError, setLoadOlderError] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [paginationAnnouncement, setPaginationAnnouncement] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [marking, setMarking] = useState(false);
  const [filter, setFilter] = useState<"all" | "unread">("all");

  useEffect(() => {
    void loadInbox();
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setFilter(params.get("filter") === "unread" ? "unread" : "all");
  }, []);

  function setNotificationFilter(next: "all" | "unread") {
    setFilter(next);
    const url = new URL(window.location.href);
    if (next === "unread") url.searchParams.set("filter", next);
    else url.searchParams.delete("filter");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }

  async function loadInbox() {
    setLoadError(null);
    try {
      const res = await fetch("/api/notifications");
      if (res.status === 401) {
        setAuthRequired(true);
        return;
      }
      if (!res.ok) {
        setLoadError(`Could not load your inbox (${res.status}).`);
        return;
      }
      const data = (await res.json()) as {
        notifications: Notification[];
        unread: number;
        unreadActivity?: number;
        needsReview?: ReviewRequest[];
        needsReviewCount?: number;
        needsReviewHasMore?: boolean;
        needsReviewNextCursor?: string | null;
        hasMore?: boolean;
        nextCursor?: string | null;
      };
      setNotifications(data.notifications);
      setNeedsReview(data.needsReview ?? []);
      setNeedsReviewCount(data.needsReviewCount ?? data.needsReview?.length ?? 0);
      setHasMoreReview(Boolean(data.needsReviewHasMore));
      setReviewNextCursor(data.needsReviewNextCursor ?? null);
      setLoadOlderReviewError(null);
      setUnread(data.unread);
      setUnreadActivity(data.unreadActivity ?? data.unread);
      setHasMore(Boolean(data.hasMore));
      setNextCursor(data.nextCursor ?? null);
      setLoadOlderError(null);
      setAuthRequired(false);
    } catch {
      setLoadError("Could not load your inbox. Check your connection and try again.");
    } finally {
      setLoaded(true);
    }
  }

  async function loadOlderNotifications() {
    if (!nextCursor || loadingOlder) return;
    setLoadingOlder(true);
    setLoadOlderError(null);
    try {
      const res = await fetch(`/api/notifications?before=${encodeURIComponent(nextCursor)}`);
      if (res.status === 401) {
        setAuthRequired(true);
        return;
      }
      if (!res.ok) throw new Error(`Could not load older notifications (${res.status}).`);
      const data = (await res.json()) as {
        notifications: Notification[];
        unread: number;
        unreadActivity?: number;
        needsReviewCount?: number;
        hasMore?: boolean;
        nextCursor?: string | null;
      };
      setNotifications((current) => {
        const seen = new Set(current.map((notification) => notification.id));
        return [...current, ...data.notifications.filter((notification) => !seen.has(notification.id))];
      });
      setNeedsReviewCount(data.needsReviewCount ?? needsReviewCount);
      setUnread(data.unread);
      setUnreadActivity(data.unreadActivity ?? data.unread);
      setHasMore(Boolean(data.hasMore));
      setNextCursor(data.nextCursor ?? null);
      setPaginationAnnouncement(`Loaded ${data.notifications.length} older notification${data.notifications.length === 1 ? "" : "s"}.`);
    } catch (error) {
      setLoadOlderError(error instanceof Error ? error.message : "Could not load older notifications. Try again.");
    } finally {
      setLoadingOlder(false);
    }
  }

  async function loadOlderReviewRequests() {
    if (!reviewNextCursor || loadingOlderReview) return;
    setLoadingOlderReview(true);
    setLoadOlderReviewError(null);
    try {
      const res = await fetch(`/api/notifications?reviewBefore=${encodeURIComponent(reviewNextCursor)}`);
      if (res.status === 401) {
        setAuthRequired(true);
        return;
      }
      if (!res.ok) throw new Error(`Could not load older review requests (${res.status}).`);
      const data = (await res.json()) as {
        needsReview?: ReviewRequest[];
        needsReviewCount?: number;
        needsReviewHasMore?: boolean;
        needsReviewNextCursor?: string | null;
        unread?: number;
      };
      const olderRequests = data.needsReview ?? [];
      const existing = new Set(needsReview.map((request) => `${request.repo}#${request.number}`));
      const addedCount = olderRequests.filter((request) => !existing.has(`${request.repo}#${request.number}`)).length;
      setNeedsReview((current) => {
        const seen = new Set(current.map((request) => `${request.repo}#${request.number}`));
        return [...current, ...olderRequests.filter((request) => !seen.has(`${request.repo}#${request.number}`))];
      });
      setNeedsReviewCount(data.needsReviewCount ?? needsReviewCount);
      setHasMoreReview(Boolean(data.needsReviewHasMore));
      setReviewNextCursor(data.needsReviewNextCursor ?? null);
      setUnread(data.unread ?? unread);
      setReviewPaginationAnnouncement(`Loaded ${addedCount} older review request${addedCount === 1 ? "" : "s"}.`);
    } catch (error) {
      setLoadOlderReviewError(error instanceof Error ? error.message : "Could not load older review requests. Try again.");
    } finally {
      setLoadingOlderReview(false);
    }
  }

  async function markAllRead() {
    setMarking(true);
    setActionError(null);
    try {
      const res = await fetch("/api/notifications", { method: "POST" });
      const data = await res.json().catch(() => ({})) as { unread?: number; error?: string };
      if (res.status === 401) {
        setAuthRequired(true);
        return;
      }
      if (!res.ok) throw new Error(data.error ?? `Could not mark notifications as read (${res.status}).`);
      setUnread(data.unread ?? needsReviewCount);
      setUnreadActivity(0);
      setNotifications((previous) => previous.map((notification) => ({ ...notification, unread: false })));
      window.dispatchEvent(new Event("forge:notifications-updated"));
      router.refresh();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not mark notifications as read. Try again.");
    } finally {
      setMarking(false);
    }
  }

  function hrefFor(notification: Notification): string {
    const number = typeof notification.data.number === "number" ? notification.data.number : null;
    if (notification.type.startsWith("pr_") && number !== null) return `/${notification.repo}/pulls/${number}`;
    if (notification.type.startsWith("intent_") && number !== null) return `/${notification.repo}/issues/${number}`;
    if (notification.type === "release_published") return `/${notification.repo}/releases`;
    return `/${notification.repo}`;
  }

  const unreadNotifications = notifications.filter((notification) => notification.unread).length;
  const visibleNotifications = filter === "unread"
    ? notifications.filter((notification) => notification.unread)
    : notifications;
  const reviewSummary = needsReview.length < needsReviewCount
    ? `Showing ${needsReview.length} of ${needsReviewCount} pull requests waiting for you`
    : `${needsReviewCount} pull request${needsReviewCount === 1 ? "" : "s"} waiting for you`;

  return (
    <div className="inbox-page">
      <header className="page-heading inbox-heading">
        <div>
          <h1>Inbox</h1>
          <p>Notifications and review requests from your organizations.</p>
        </div>
        <div className="inbox-heading-actions">
          {!authRequired && !loadError && <span className="inbox-unread-count"><Bell size={14} aria-hidden="true" />{unread} unread</span>}
          {!authRequired && !loadError && unreadNotifications > 0 && (
            <button className="btn inbox-mark-read" disabled={marking} onClick={markAllRead}>
              <CheckCheck size={14} aria-hidden="true" />{marking ? "Marking…" : "Mark all read"}
            </button>
          )}
        </div>
      </header>

      {(needsReview.length > 0 || needsReviewCount > 0) && (
        <section className="inbox-review card" aria-labelledby="needs-review-heading">
          <div className="inbox-section-heading">
            <span className="inbox-section-icon"><ShieldCheck size={16} aria-hidden="true" /></span>
            <span>
              <h2 id="needs-review-heading">Needs your review</h2>
              <p>{reviewSummary}</p>
            </span>
          </div>
          {needsReview.map((request) => (
            <Link key={`${request.repo}-${request.number}`} href={`/${request.repo}/pulls/${request.number}`} className="inbox-review-row">
              <span className="inbox-review-pr"><GitPullRequest size={16} aria-hidden="true" /></span>
              <span className="inbox-row-copy">
                <span className="inbox-row-title">{request.title}<span>#{request.number}</span></span>
                <span className="inbox-row-meta">
                  <span className="mono">{request.repo}</span>
                  {request.source === "codeowners" && <span className="inbox-assignment"><Wrench size={10} aria-hidden="true" />CODEOWNERS</span>}
                </span>
              </span>
              <ArrowRight size={15} aria-hidden="true" />
            </Link>
          ))}
          {hasMoreReview && (
            <div className="inbox-pagination inbox-review-pagination">
              {loadOlderReviewError && <p role="alert">{loadOlderReviewError}</p>}
              <button className="btn" disabled={loadingOlderReview} onClick={() => void loadOlderReviewRequests()}>
                {loadingOlderReview ? "Loading review requests…" : loadOlderReviewError ? "Retry loading review requests" : "Load more review requests"}
              </button>
            </div>
          )}
        </section>
      )}

      <div className="inbox-toolbar">
        <div className="inbox-filter-group" role="group" aria-label="Filter notifications">
          <button type="button" className={filter === "all" ? "is-active" : ""} aria-pressed={filter === "all"} onClick={() => setNotificationFilter("all")}>
            All<span>{notifications.length}</span>
          </button>
          <button type="button" className={filter === "unread" ? "is-active" : ""} aria-pressed={filter === "unread"} onClick={() => setNotificationFilter("unread")}>
            Unread<span>{unreadNotifications}</span>
          </button>
        </div>
        {!authRequired && !loadError && (
          <span className="inbox-latest-note">
            {hasMore ? `Showing latest ${notifications.length}` : `${notifications.length} notification${notifications.length === 1 ? "" : "s"}`}
          </span>
        )}
      </div>

      {actionError && <div className="inbox-action-error" role="alert"><X size={14} aria-hidden="true" />{actionError}</div>}

      <div className="inbox-notifications card" aria-busy={!loaded || loadingOlder}>
        {!loaded && (
          <div className="inbox-loading" role="status" aria-label="Loading notifications">
            {[0, 1, 2].map((index) => (
              <div key={index} className="inbox-skeleton-row">
                <div className="skeleton h-8 w-8 rounded-lg" />
                <div><div className="skeleton h-3.5 w-2/3" /><div className="skeleton h-3 w-1/3 mt-2" /></div>
              </div>
            ))}
          </div>
        )}
        {loaded && authRequired && (
          <div className="inbox-empty">
            <span className="inbox-empty-icon"><Bell size={20} aria-hidden="true" /></span>
            <h2>Sign in to view your inbox</h2>
            <p>Your notifications and review requests are tied to your account.</p>
            <Link href="/login?next=%2Fnotifications" className="btn btn-primary">Sign in</Link>
          </div>
        )}
        {loaded && loadError && (
          <div className="inbox-empty">
            <span className="inbox-empty-icon is-error"><X size={20} aria-hidden="true" /></span>
            <h2>Inbox unavailable</h2>
            <p role="alert">{loadError}</p>
            <button className="btn" onClick={() => { setLoaded(false); void loadInbox(); }}>Try again</button>
          </div>
        )}
        {loaded && !authRequired && !loadError && visibleNotifications.length === 0 && (
          <div className="inbox-empty">
            <span className="inbox-empty-icon"><CheckCheck size={20} aria-hidden="true" /></span>
            <h2>{filter === "unread" ? unreadActivity > 0 && hasMore ? "No unread notifications in loaded activity" : "No unread notifications" : notifications.length === 0 && needsReviewCount === 0 ? "All caught up" : "No recent notifications"}</h2>
            <p>{filter === "unread"
              ? unreadActivity > 0 && hasMore ? "Load older notifications to check for unread activity. Review requests stay listed above until they’re handled." : "You’ve read all activity. Review requests stay listed above until they’re handled."
              : "Activity from your organizations will appear here."}</p>
            {filter === "unread" && notifications.length > 0 && <button className="btn" onClick={() => setNotificationFilter("all")}>View all notifications</button>}
          </div>
        )}
        {loaded && !authRequired && !loadError && visibleNotifications.map((notification) => (
          <Link key={notification.id} href={hrefFor(notification)} className={`inbox-notification-row ${notification.unread ? "is-unread" : ""}`}>
            <span className={`inbox-notification-icon ${activityTone(notification.type)}`}>{activityIcon(notification.type)}</span>
            <span className="inbox-row-copy">
              <span className="inbox-notification-line"><strong>{notification.actor ?? "Someone"}</strong> {activityLabel(notification.type)}</span>
              {typeof notification.data.title === "string" && <span className="inbox-row-title">{notification.data.title}</span>}
              <span className="inbox-row-meta">
                <span className="mono">{notification.repo}</span><span aria-hidden="true">·</span>
                <Clock3 size={11} aria-hidden="true" /><time dateTime={notification.createdAt ?? undefined}>{timeAgo(notification.createdAt)}</time>
              </span>
            </span>
            {notification.unread && <span className="inbox-unread-dot" aria-label="Unread" />}
            <ArrowRight className="inbox-row-arrow" size={14} aria-hidden="true" />
          </Link>
        ))}
        {loaded && !authRequired && !loadError && hasMore && (
          <div className="inbox-pagination">
            {loadOlderError && <p role="alert">{loadOlderError}</p>}
            <button className="btn" disabled={loadingOlder} onClick={() => void loadOlderNotifications()}>
              {loadingOlder ? "Loading older notifications…" : loadOlderError ? "Retry loading older notifications" : "Load older notifications"}
            </button>
          </div>
        )}
      </div>
      {paginationAnnouncement && <p className="sr-only" role="status" aria-live="polite">{paginationAnnouncement}</p>}
      {reviewPaginationAnnouncement && <p className="sr-only" role="status" aria-live="polite">{reviewPaginationAnnouncement}</p>}
    </div>
  );
}

function activityLabel(type: string): string {
  return TYPE_LABELS[type] ?? "updated a repository";
}

function activityIcon(type: string) {
  if (type === "pr_merged") return <GitMerge size={16} aria-hidden="true" />;
  if (type.startsWith("pr_")) return <GitPullRequest size={16} aria-hidden="true" />;
  if (type.startsWith("intent_")) return <CheckCheck size={16} aria-hidden="true" />;
  if (type === "release_published") return <Tag size={16} aria-hidden="true" />;
  if (type === "branch_deleted") return <GitBranch size={16} aria-hidden="true" />;
  return <Bell size={16} aria-hidden="true" />;
}

function activityTone(type: string): string {
  if (type.startsWith("pr_")) return type === "pr_merged" ? "is-purple" : "is-blue";
  if (type.startsWith("intent_")) return "is-green";
  if (type === "release_published") return "is-yellow";
  return "is-neutral";
}

function timeAgo(iso: string | null): string {
  if (!iso) return "";
  const seconds = Math.max(1, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}
