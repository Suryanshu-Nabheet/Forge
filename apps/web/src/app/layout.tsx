import type { Metadata } from "next";
import { cookies } from "next/headers";
import "./globals.css";
import { CommandPalette } from "@/components/CommandPalette";
import { SiteHeader } from "@/components/SiteHeader";
import { ForgeMark } from "@/components/ForgeBrand";
import { currentUser } from "@/server/session";

export const metadata: Metadata = {
  title: "Forge",
  description: "Git hosting and code collaboration for teams",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const cookieStore = await cookies();
  if (process.env.FORGE_TEST_ROOT_LAYOUT_ERROR === "1"
    && cookieStore.get("forge-test-root-layout-error")?.value === "1") {
    throw new Error("test-only root layout failure");
  }
  const theme = cookieStore.get("forge-theme")?.value === "light" ? "light" : "dark";
  const user = await currentUser().catch(() => null);
  return (
    <html lang="en" className={theme}>
      <body>
        <CommandPalette repos={[]} />
        <div className="min-h-screen flex flex-col">
          <SiteHeader
            unread={0}
            userName={user?.name ?? null}
            userHandle={user?.handle ?? null}
            initialTheme={theme}
          />
          <main className="site-main flex-1 w-full mx-auto px-4 py-7">{children}</main>
          <footer className="border-t py-3 text-center text-xs text-[var(--text-faint)]">
            <span className="inline-flex items-center justify-center gap-2"><ForgeMark size={17} /><span className="font-semibold text-[var(--text-dim)]">Forge</span></span>
          </footer>
        </div>
      </body>
    </html>
  );
}
