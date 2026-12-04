"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Command, Inbox, LayoutDashboard, Plus, Search } from "lucide-react";
import { ForgeBrand } from "@/components/ForgeBrand";
import { SignOutButton } from "@/components/SignOutButton";
import { ThemeToggle } from "@/components/ThemeToggle";

export function SiteHeader({ unread, userName, userHandle, initialTheme }: { unread: number; userName: string | null; userHandle: string | null; initialTheme: "dark" | "light" }) {
  const pathname = usePathname();
  const isDashboard = pathname === "/";
  const isSearch = pathname.startsWith("/search");
  const isInbox = pathname.startsWith("/notifications");

  return (
    <header className="site-header sticky top-0 z-40">
      <nav aria-label="Main navigation" className="site-nav">
        <ForgeBrand />
        <div className="site-nav-links">
          <Link href="/" aria-current={isDashboard ? "page" : undefined} className={"site-nav-link" + (isDashboard ? " is-active" : "")}>
            <LayoutDashboard size={16} aria-hidden="true" /><span>Dashboard</span>
          </Link>
          <Link href="/search" aria-current={isSearch ? "page" : undefined} className={"site-nav-link" + (isSearch ? " is-active" : "")}>
            <Search size={16} aria-hidden="true" /><span>Search</span>
          </Link>
          <Link href="/notifications" aria-current={isInbox ? "page" : undefined} className={"site-nav-link" + (isInbox ? " is-active" : "")}>
            <Inbox size={16} aria-hidden="true" /><span>Inbox</span>
            {unread > 0 && <span className="notification-count">{unread > 99 ? "99+" : unread}</span>}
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
          <Link href="/new" className="new-repo-button"><Plus size={16} aria-hidden="true" /><span>New</span></Link>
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
