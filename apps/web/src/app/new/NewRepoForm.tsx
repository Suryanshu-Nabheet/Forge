"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export default function NewRepoForm() {
  const router = useRouter();
  const [orgSlug, setOrgSlug] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<"public" | "private">("public");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authExpired, setAuthExpired] = useState(false);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/repos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orgSlug, name, description, visibility }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.ok) router.push(`/${orgSlug}/${name}`);
      else if (res.status === 401) setAuthExpired(true);
      else setError(data.error ?? "Could not create repository.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (authExpired) {
    return (
      <div className="max-w-xl">
        <h1 className="text-lg font-semibold mb-2">New repository</h1>
        <div className="card p-5">
          <p className="text-[13px] text-[var(--text-dim)] mb-4">Your session ended. Sign in again to create this repository.</p>
          <a className="btn btn-primary" href="/login?next=%2Fnew">Sign in</a>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-xl">
      <h1 className="text-lg font-semibold mb-4">New repository</h1>
      <div className="card p-5 space-y-4">
        <div className="flex gap-3">
          <div className="flex-1">
            <label htmlFor="repo-org-slug" className="text-[13px] text-[var(--text-dim)] block mb-1">Org slug</label>
            <input id="repo-org-slug" className="input mono" value={orgSlug} onChange={(e) => setOrgSlug(e.target.value)} placeholder="acme" autoComplete="off" />
          </div>
          <div className="flex-1">
            <label htmlFor="repo-name" className="text-[13px] text-[var(--text-dim)] block mb-1">Repository name</label>
            <input id="repo-name" className="input mono" value={name} onChange={(e) => setName(e.target.value)} placeholder="iris" autoComplete="off" />
          </div>
        </div>
        <div>
          <label htmlFor="repo-description" className="text-[13px] text-[var(--text-dim)] block mb-1">Description</label>
          <input id="repo-description" className="input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Service iris" />
        </div>
        <div>
          <label htmlFor="repo-visibility" className="text-[13px] text-[var(--text-dim)] block mb-1">Visibility</label>
          <select id="repo-visibility" className="input" style={{ width: "auto" }} value={visibility} onChange={(e) => setVisibility(e.target.value as "public" | "private")}>
            <option value="public">Public</option>
            <option value="private">Private</option>
          </select>
        </div>
        {error && <div className="text-[13px] text-[var(--red)]" role="alert">{error}</div>}
        <div className="flex justify-end">
          <button className="btn btn-primary" disabled={busy || !orgSlug.trim() || !name.trim()} onClick={submit}>
            {busy ? "Creating…" : "Create repository"}
          </button>
        </div>
      </div>
    </div>
  );
}
