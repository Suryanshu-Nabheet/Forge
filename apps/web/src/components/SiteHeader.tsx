"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Command, Inbox, LayoutDashboard, Plus, RefreshCw, Search } from "lucide-react";
import { ForgeBrand } from "@/components/ForgeBrand";
import { SignOutButton } from "@/components/SignOutButton";
import { ThemeToggle } from "@/components/ThemeToggle";

export function SiteHeader({ unread, userName, userHandle, initialTheme }: { unread: number; userName: string | null; userHandle: string | null; initialTheme: "dark" | "light" }) {
  const pathname = usePathname();
  const isDashboard = pathname === "/";
  const isInbox = pathname.startsWith("/notifications");
  const [notificationUnread, setNotificationUnread] = useState(unread);
  const [notificationRefreshAttempt, setNotificationRefreshAttempt] = useState(0);
  const [notificationRefreshFailed, setNotificationRefreshFailed] = useState(false);
  const [notificationRefreshPending, setNotificationRefreshPending] = useState(false);

  useEffect(() => setNotificationUnread(unread), [unread]);

  useEffect(() => {
    if (!userHandle) {
      setNotificationUnread(0);
      setNotificationRefreshFailed(false);
      setNotificationRefreshPending(false);
      return;
    }

    let active = true;
    let currentRequest: AbortController | undefined;
    const refreshUnread = async () => {
      currentRequest?.abort();
      const controller = new AbortController();
      currentRequest = controller;
      try {
        const response = await fetch("/api/notifications?summary=1", {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`Notification summary returned ${response.status}`);
        const payload = await response.json() as { unread?: unknown };
        if (typeof payload.unread !== "number" || !Number.isSafeInteger(payload.unread) || payload.unread < 0) {
          throw new Error("Notification summary returned an invalid unread count");
        }
        if (active && !controller.signal.aborted) {
          setNotificationUnread(payload.unread);
          setNotificationRefreshFailed(false);
          setNotificationRefreshPending(false);
        }
      } catch {
        if (active && !controller.signal.aborted) {
          setNotificationRefreshFailed(true);
          setNotificationRefreshPending(false);
        }
      }
    };
    const handleNotificationsUpdated = () => { void refreshUnread(); };

    void refreshUnread();
    window.addEventListener("forge:notifications-updated", handleNotificationsUpdated);
    return () => {
      active = false;
      currentRequest?.abort();
      window.removeEventListener("forge:notifications-updated", handleNotificationsUpdated);
    };
  }, [userHandle, notificationRefreshAttempt]);

  return (
    <header className="site-header sticky top-0 z-40">
      <nav aria-label="Main navigation" className="site-nav">
        <ForgeBrand />
        <div className="site-nav-links">
          <Link prefetch={false} href="/" aria-current={isDashboard ? "page" : undefined} className={"site-nav-link" + (isDashboard ? " is-active" : "")}>
            <LayoutDashboard size={16} aria-hidden="true" /><span>Dashboard</span>
          </Link>
          <Link href="/notifications" aria-current={isInbox ? "page" : undefined} className={"site-nav-link" + (isInbox ? " is-active" : "")}>
            <Inbox size={16} aria-hidden="true" /><span>Inbox</span>
            {notificationUnread > 0 && (
              <span className="notification-count" aria-label={`${notificationUnread} unread notifications`} aria-live="polite">
                {notificationUnread > 99 ? "99+" : notificationUnread}
              </span>
            )}
          </Link>
          {(notificationRefreshFailed || notificationRefreshPending) && (
            <>
              <span className="notification-refresh-status sr-only" role="status">
                {notificationRefreshPending
                  ? "Refreshing unread notification count."
                  : "Could not refresh unread notifications. Showing the last known count."}
              </span>
              <button
                type="button"
                className="notification-refresh-button"
                aria-label="Retry unread notification count refresh"
                title="Unread count may be out of date. Retry refresh."
                aria-busy={notificationRefreshPending}
                disabled={notificationRefreshPending}
                onClick={() => {
                  setNotificationRefreshFailed(false);
                  setNotificationRefreshPending(true);
                  setNotificationRefreshAttempt((attempt) => attempt + 1);
                }}
              >
                <RefreshCw size={13} aria-hidden="true" />
              </button>
            </>
          )}
        </div>
        <button
          type="button"
          className="command-search"
          aria-label="Open command palette"
          onClick={() => window.dispatchEvent(new Event("forge:open-command-palette"))}
        >
          <Search size={15} aria-hidden="true" />
          <span>Search or jump to…</span>
          <kbd><Command size={11} aria-hidden="true" />K</kbd>
        </button>
        <div className="site-nav-actions">
          <Link href="/new" className="new-repo-button" aria-label="Create a new repository" title="Create a new repository"><Plus size={16} aria-hidden="true" /><span>New</span></Link>
          <ThemeToggle initialTheme={initialTheme} />
          {userName && userHandle ? (
            <SignOutButton name={userName} handle={userHandle} />
          ) : (
            <Link href="/login" className="sign-in-link">Sign in</Link>
          )}
        </div>
      </nav>
    </header>
  );
}
