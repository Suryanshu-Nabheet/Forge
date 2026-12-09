import type { Metadata } from "next";
import { cookies } from "next/headers";
import { Suspense } from "react";
import "./globals.css";
import { CommandPalette } from "@/components/CommandPalette";
import { SiteHeader } from "@/components/SiteHeader";
import { ForgeBrand, ForgeMark } from "@/components/ForgeBrand";
import { ThemeToggle } from "@/components/ThemeToggle";
import { currentUser } from "@/server/session";
import { countUnreadNotifications } from "@/server/api";

export const metadata: Metadata = {
  title: "Forge",
  description: "Git hosting and code collaboration for teams",
};

async function LoadedNavigation({ initialTheme }: { initialTheme: "dark" | "light" }) {
  const user = await currentUser().catch(() => null);
  const unread = user ? await countUnreadNotifications(user.id).catch(() => 0) : 0;
  return (
    <SiteHeader
      unread={unread}
      userName={user?.name ?? null}
      userHandle={user?.handle ?? null}
      initialTheme={initialTheme}
    />
  );
}

function NavigationLoading({ initialTheme }: { initialTheme: "dark" | "light" }) {
  return (
    <header className="site-header sticky top-0 z-40" aria-busy="true">
      <nav aria-label="Main navigation" className="site-nav">
        <ForgeBrand />
        <span role="status" aria-label="Loading navigation" aria-live="polite" className="sr-only">
          Loading navigation…
        </span>
        <div className="site-nav-actions"><ThemeToggle initialTheme={initialTheme} /></div>
      </nav>
    </header>
  );
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const cookieStore = await cookies();
  const theme = cookieStore.get("forge-theme")?.value === "light" ? "light" : "dark";
  return (
    <html lang="en" className={theme}>
      <body>
        <CommandPalette repos={[]} />
        <div className="min-h-screen flex flex-col">
          <Suspense fallback={<NavigationLoading initialTheme={theme} />}>
            <LoadedNavigation initialTheme={theme} />
          </Suspense>
          <main className="site-main flex-1 w-full mx-auto px-4 py-7">{children}</main>
          <footer className="border-t py-3 text-center text-xs text-[var(--text-faint)]">
            <span className="inline-flex items-center justify-center gap-2"><ForgeMark size={17} /><span className="font-semibold text-[var(--text-dim)]">Forge</span></span>
          </footer>
        </div>
      </body>
    </html>
  );
}
