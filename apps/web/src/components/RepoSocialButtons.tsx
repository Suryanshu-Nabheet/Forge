"use client";

import { useState } from "react";
import { Eye, GitFork, Star } from "lucide-react";

interface Social {
  stars: number;
  watchers: number;
  forks: number;
  starred: boolean;
  watching: boolean;
}

function redirectToLogin() {
  const next = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  window.location.href = `/login?next=${encodeURIComponent(next)}`;
}

/** Star / Watch / Fork buttons on the repo header, with live counts. */
export function RepoSocialButtons({ org, repo, social, signedIn, forkedFrom }: {
  org: string;
  repo: string;
  social: Social;
  signedIn: boolean;
  forkedFrom: string | null;
}) {
  const [state, setState] = useState(social);
  const [busy, setBusy] = useState<"" | "star" | "watch" | "fork">("");
  const [error, setError] = useState<string | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const signInHref = `/login?next=${encodeURIComponent(`/${org}/${repo}`)}`;

  function expiredSessionMessage(res: Response, action: "star" | "watch" | "fork"): string | null {
    if (res.status !== 401) return null;
    setSessionExpired(true);
    if (action === "star") return "Your session ended. The repository was not starred.";
    if (action === "watch") return "Your session ended. The repository was not added to your watch list.";
    return "Your session ended. No fork was created.";
  }

  async function toggle(kind: "star" | "watch") {
    if (!signedIn) {
      redirectToLogin();
      return;
    }
    setBusy(kind);
    setError(null);
    try {
      const res = await fetch(`/api/${org}/${repo}/${kind}`, { method: "POST" });
      const data = (await res.json().catch(() => null)) as { starred?: boolean; watching?: boolean; stars?: number; watchers?: number; error?: string } | null;
      const expiredMessage = expiredSessionMessage(res, kind);
      if (expiredMessage) throw new Error(expiredMessage);
      if (!res.ok) throw new Error(data?.error ?? `failed (${res.status})`);
      setState((s) => ({
        ...s,
        starred: data?.starred ?? s.starred,
        watching: data?.watching ?? s.watching,
        stars: data?.stars ?? s.stars,
        watchers: data?.watchers ?? s.watchers,
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  }

  async function fork() {
    if (!signedIn) {
      redirectToLogin();
      return;
    }
    setBusy("fork");
    setError(null);
    try {
      const res = await fetch(`/api/${org}/${repo}/fork`, { method: "POST" });
      const data = (await res.json().catch(() => null)) as { orgSlug?: string; name?: string; error?: string } | null;
      const expiredMessage = expiredSessionMessage(res, "fork");
      if (expiredMessage) throw new Error(expiredMessage);
      if (!res.ok) throw new Error(data?.error ?? `failed (${res.status})`);
      window.location.href = `/${data?.orgSlug ?? org}/${data?.name ?? repo}`;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy("");
    }
  }

  return (
    <div className="repo-social">
      {error && (
        <span className="text-xs text-[var(--red)]" role="alert" aria-atomic="true">
          {error}{sessionExpired && <> <a className="underline" href={signInHref}>Sign in to continue</a></>}
        </span>
      )}
      <button
        className="btn text-xs flex items-center gap-1.5"
        disabled={busy !== "" || sessionExpired}
        onClick={() => void toggle("star")}
        title={state.starred ? "Unstar" : "Star"}
      >
        <Star size={14} aria-hidden="true" className={state.starred ? "text-[var(--yellow)]" : ""} />
        {state.starred ? "Starred" : "Star"}
        <span className="mono text-[10px] text-[var(--text-faint)] border border-[var(--border-strong)] rounded-full px-1.5">
          {state.stars}
        </span>
      </button>
      <button
        className="btn text-xs flex items-center gap-1.5"
        disabled={busy !== "" || sessionExpired}
        onClick={() => void toggle("watch")}
        title={state.watching ? "Unwatch" : "Watch"}
      >
        <Eye size={14} aria-hidden="true" />
        {state.watching ? "Watching" : "Watch"}
        <span className="mono text-[10px] text-[var(--text-faint)] border border-[var(--border-strong)] rounded-full px-1.5">
          {state.watchers}
        </span>
      </button>
      <button
        className="btn text-xs flex items-center gap-1.5"
        disabled={busy !== "" || sessionExpired || forkedFrom !== null}
        onClick={() => void fork()}
        title={forkedFrom ? "This repo is a fork" : "Fork this repository"}
      >
        <GitFork size={14} aria-hidden="true" />
        Fork
        <span className="mono text-[10px] text-[var(--text-faint)] border border-[var(--border-strong)] rounded-full px-1.5">
          {state.forks}
        </span>
      </button>
    </div>
  );
}
