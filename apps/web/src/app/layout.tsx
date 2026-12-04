import type { Metadata } from "next";
import { cookies } from "next/headers";
import "./globals.css";
import { CommandPalette } from "@/components/CommandPalette";
import { SiteHeader } from "@/components/SiteHeader";
import { ForgeMark } from "@/components/ForgeBrand";
import { currentUser } from "@/server/session";
import { listRepos } from "@/server/api";
import { countUnreadNotifications } from "@/server/api";

export const metadata: Metadata = {
  title: "Forge",
  description: "Git hosting and code collaboration for teams",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const cookieStore = await cookies();
  const theme = cookieStore.get("forge-theme")?.value === "light" ? "light" : "dark";
  let repos: Array<{ orgSlug: string; name: string }> = [];
  let userName: string | null = null;
  let userHandle: string | null = null;
  let unread = 0;
  let userId: number | null = null;
  try {
    const u = await currentUser();
    userName = u?.name ?? null;
    userHandle = u?.handle ?? null;
    userId = u?.id ?? null;
  } catch { userName = null; }
  try {
    repos = (await listRepos(userId, 30)).map((r) => ({ orgSlug: r.orgSlug, name: r.name }));
  } catch { repos = []; } // palette degrades gracefully pre-migration
  try {
    if (userId !== null) unread = await countUnreadNotifications(userId);
  } catch { unread = 0; }
  return (
    <html lang="en" className={theme}>
      <body>
        <CommandPalette repos={repos} />
        <div className="min-h-screen flex flex-col">
          <SiteHeader unread={unread} userName={userName} userHandle={userHandle} initialTheme={theme} />
          <main className="site-main flex-1 w-full mx-auto px-4 py-7">{children}</main>
          <footer className="border-t py-3 text-center text-xs text-[var(--text-faint)]">
            <span className="inline-flex items-center justify-center gap-2"><ForgeMark size={17} /><span className="font-semibold text-[var(--text-dim)]">Forge</span></span>
          </footer>
        </div>
      </body>
    </html>
  );
}
