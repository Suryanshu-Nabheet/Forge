"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Command, Inbox, LayoutDashboard, Plus, Search } from "lucide-react";
import { ForgeBrand } from "@/components/ForgeBrand";
import { SignOutButton } from "@/components/SignOutButton";
import { ThemeToggle } from "@/components/ThemeToggle";

export function SiteHeader({ unread, userName, userHandle, initialTheme }: { unread: number; userName: string | null; userHandle: string | null; initialTheme: "dark" | "light" }) {
  const pathname = usePathname();
  const isDashboard = pathname === "/";
  const isInbox = pathname.startsWith("/notifications");
  const [notificationUnread, setNotificationUnread] = useState(unread);

  useEffect(() => setNotificationUnread(unread), [unread]);

  useEffect(() => {
    if (!userHandle) {
      setNotificationUnread(0);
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
        if (!response.ok) return;
        const payload = await response.json() as { unread?: unknown };
        if (active && typeof payload.unread === "number" && Number.isSafeInteger(payload.unread) && payload.unread >= 0) {
          setNotificationUnread(payload.unread);
        }
      } catch {
        // Keep the last known count when the notification service is unavailable.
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
  }, [userHandle]);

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
