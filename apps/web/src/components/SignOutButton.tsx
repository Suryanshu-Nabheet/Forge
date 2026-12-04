"use client";

// Signed-in nav chip: shows the user's name, signs out on click.

import { useRouter } from "next/navigation";
import { useState } from "react";
import { ChevronDown } from "lucide-react";

export function SignOutButton({ name }: { name: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function signOut() {
    setBusy(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
      router.push("/login");
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      onClick={signOut}
      disabled={busy}
      aria-label={`Sign out ${name}`}
      title="Sign out"
      className="text-[13px] text-[var(--text-dim)] hover:text-[var(--text)] flex items-center gap-1.5 px-1"
    >
      <span className="w-7 h-7 rounded-full bg-[var(--accent-dim)] text-[11px] flex items-center justify-center text-[var(--accent)] font-bold">
        {name.slice(0, 1).toUpperCase()}
      </span>
      <span className="hidden sm:inline">{busy ? "…" : name}</span>
      <ChevronDown size={13} aria-hidden="true" />
    </button>
  );
}
