"use client";

// Signed-in account control: profile and settings stay separate from sign-out.

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ChevronDown, LogOut, Settings, UserRound } from "lucide-react";

const SIGN_OUT_TIMEOUT_MS = 10_000;

export function SignOutButton({ name, handle }: { name: string; handle: string }) {
  const router = useRouter();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  async function signOut() {
    setError("");
    setBusy(true);
    try {
      const response = await fetch("/api/auth/logout", {
        method: "POST",
        signal: AbortSignal.timeout(SIGN_OUT_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error("Sign out request failed");
      router.replace("/login");
      router.refresh();
    } catch {
      setError("Could not sign out. Check your connection and try again.");
      setBusy(false);
    }
  }

  return (
    <div
      className="account-menu"
      ref={rootRef}
      onBlur={(event) => {
        if (busy) return;
        if (!(event.relatedTarget instanceof Node) || !rootRef.current?.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        onClick={() => { setError(""); setOpen((value) => !value); }}
        aria-expanded={open}
        aria-controls="account-menu-panel"
        aria-label={`Account menu for ${name}`}
        title="Account menu"
        className="account-menu-trigger"
      >
        <span className="account-menu-avatar" aria-hidden="true">
          {Array.from(name.trim())[0]?.toLocaleUpperCase() ?? "?"}
        </span>
        <span className="account-menu-name">{name}</span>
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      <div className="account-menu-popover" id="account-menu-panel" hidden={!open}>
          <div className="account-menu-identity">
            <span className="account-menu-full-name">{name}</span>
            <span className="account-menu-handle">@{handle}</span>
          </div>
          <nav aria-label="Account menu" className="account-menu-links">
            <Link prefetch={false} href={`/u/${encodeURIComponent(handle)}`} onClick={() => setOpen(false)}>
              <UserRound size={15} aria-hidden="true" /> Your profile
            </Link>
            <Link href="/settings" onClick={() => setOpen(false)}>
              <Settings size={15} aria-hidden="true" /> Account settings
            </Link>
          </nav>
          <div className="account-menu-footer">
            <button type="button" onClick={signOut} disabled={busy} className="account-menu-sign-out">
              <LogOut size={15} aria-hidden="true" /> {busy ? "Signing out…" : "Sign out"}
            </button>
            {error && <p className="account-menu-error" role="alert">{error}</p>}
          </div>
      </div>
    </div>
  );
}
