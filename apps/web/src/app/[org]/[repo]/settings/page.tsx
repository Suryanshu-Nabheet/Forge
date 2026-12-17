"use client";

import { useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { WebhooksPanel } from "@/components/WebhooksPanel";

interface Settings {
  protectedBranches: string[];
  visibility: "public" | "private";
  authenticated: boolean;
  canManageProtection: boolean;
  canManageWebhooks: boolean;
}

export default function RepoSettingsPage() {
  const { org: orgSlug, repo: repoName } = useParams<{ org: string; repo: string }>();
  const repoKey = `${orgSlug}/${repoName}`;
  const [settingsState, setSettingsState] = useState<{ repoKey: string; data: Settings } | null>(null);
  const settings = settingsState?.repoKey === repoKey ? settingsState.data : null;
  const [draft, setDraft] = useState("");
  const [errorState, setErrorState] = useState<{ repoKey: string; message: string } | null>(null);
  const error = errorState?.repoKey === repoKey ? errorState.message : null;
  const [busy, setBusy] = useState(false);
  const settingsRequest = useRef<AbortController | null>(null);

  async function load() {
    settingsRequest.current?.abort();
    const controller = new AbortController();
    settingsRequest.current = controller;
    setError(null);
    try {
      const res = await fetch(`/api/${orgSlug}/${repoName}/settings`, { signal: controller.signal });
      if (!res.ok) throw new Error(`Could not load repository settings (${res.status}).`);
      const data = (await res.json()) as Settings;
      if (controller.signal.aborted) return;
      setSettingsState({ repoKey, data });
      setDraft(data.protectedBranches.join(", "));
    } catch (e) {
      if (!controller.signal.aborted) {
        setErrorState({ repoKey, message: e instanceof Error ? e.message : "Could not load repository settings." });
      }
    } finally {
      if (settingsRequest.current === controller) settingsRequest.current = null;
    }
  }
  useEffect(() => {
    void load();
    return () => {
      settingsRequest.current?.abort();
      settingsRequest.current = null;
    };
  }, [orgSlug, repoName]); // eslint-disable-line react-hooks/exhaustive-deps

  function setError(message: string | null) {
    setErrorState(message ? { repoKey, message } : null);
  }

  async function save() {
    setBusy(true); setError(null);
    try {
      const branches = draft.split(",").map((b) => b.trim()).filter(Boolean);
      const res = await fetch(`/api/${orgSlug}/${repoName}/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ protectedBranches: branches }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `failed (${res.status})`);
      setSettingsState({ repoKey, data: { ...(settings as Settings), protectedBranches: branches } });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (!settings) {
    return error ? (
      <div className="max-w-xl card p-5 space-y-3">
        <p className="text-[13px] text-[var(--red)]" role="alert">{error}</p>
        <button className="btn" onClick={() => void load()}>Try again</button>
      </div>
    ) : <div className="text-[var(--text-dim)] text-[13px]">Loading repository settings…</div>;
  }

  async function deleteRepo() {
    if (!confirm(`Delete ${orgSlug}/${repoName} permanently? This removes all code, PRs, issues, and history.`)) return;
    setBusy(true); setError(null);
    try {
      const res = await fetch(`/api/orgs/${orgSlug}/repos/${repoName}`, { method: "DELETE" });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `failed (${res.status})`);
      window.location.href = `/${orgSlug}`;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  }

  return (
    <div className="max-w-xl space-y-6">
      <section>
        <h2 className="text-lg font-semibold mb-1">Branch protection</h2>
        <p className="text-[13px] text-[var(--text-dim)] mb-3">
          Protected branches reject force-pushes and deletions. Merging into a protected branch
          requires at least one approving review. Admins only. Comma-separated list.
        </p>
        {settings.canManageProtection ? (
          <div className="card p-4 space-y-3">
            <label htmlFor="protected-branches" className="text-[13px] text-[var(--text-dim)]">Protected branch names, separated by commas</label>
            <form onSubmit={(event) => { event.preventDefault(); void save(); }} className="space-y-3">
              <input
                id="protected-branches"
                className="input mono"
                value={draft}
                onChange={(e) => { setDraft(e.target.value); setError(null); }}
                placeholder="main, release"
              />
              <div className="flex items-center gap-3">
                <button className="btn btn-primary" type="submit" disabled={busy}>
                  {busy ? "Saving…" : "Save protection rules"}
                </button>
                <span className="text-xs text-[var(--text-faint)]">
                  {settings.protectedBranches.length} protected
                </span>
              </div>
            </form>
          </div>
        ) : (
          <div className="card p-4 text-[13px] text-[var(--text-dim)]">
            <p>Protected branches: <span className="mono">{settings.protectedBranches.join(", ") || "none"}</span></p>
            <p className="mt-2">Only organization admins can change branch protection.</p>
          </div>
        )}
      </section>

      <section>
        <h2 className="text-lg font-semibold mb-1">Webhooks</h2>
        <p className="text-[13px] text-[var(--text-dim)] mb-3">
          Deliver signed event payloads (push, pull_request, pr_merged, ping) to your endpoints.
          Each delivery is HMAC-SHA256 signed with a per-hook secret (<code className="mono">X-Forge-Signature</code>).
        </p>
        {settings.canManageWebhooks ? (
          <WebhooksPanel org={orgSlug} repo={repoName} />
        ) : (
          <div className="card p-4 text-[13px] text-[var(--text-dim)]">
            <p>{settings.authenticated ? "Only organization members can manage webhooks for this repository." : "Sign in as an organization member to manage webhooks for this repository."}</p>
            {!settings.authenticated && <a className="btn mt-3" href={`/login?next=${encodeURIComponent(`/${orgSlug}/${repoName}/settings`)}`}>Sign in</a>}
          </div>
        )}
      </section>

      {settings.canManageProtection && (
        <section>
          <h2 className="text-lg font-semibold mb-1" style={{ color: "var(--red)" }}>Danger zone</h2>
          <p className="text-[13px] text-[var(--text-dim)] mb-3">
            Deleting a repository erases its git history, pull requests, intents, and index. This cannot be undone.
          </p>
          <button className="btn" style={{ borderColor: "var(--red)", color: "var(--red)" }} disabled={busy} onClick={deleteRepo}>
            Delete this repository
          </button>
        </section>
      )}
      {error && <div className="text-[13px] text-[var(--red)]" role="alert">{error}</div>}
    </div>
  );
}
