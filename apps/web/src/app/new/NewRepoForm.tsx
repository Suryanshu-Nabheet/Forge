"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Globe2, LockKeyhole, ShieldCheck } from "lucide-react";

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,38}$/;

export default function NewRepoForm() {
  const router = useRouter();
  const [orgSlug, setOrgSlug] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<"public" | "private">("public");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authExpired, setAuthExpired] = useState(false);
  const fallbackTimer = useRef<number | null>(null);

  useEffect(() => () => {
    if (fallbackTimer.current !== null) window.clearTimeout(fallbackTimer.current);
  }, []);

  const orgValid = SLUG_PATTERN.test(orgSlug.trim());
  const nameValid = SLUG_PATTERN.test(name.trim());
  const canCreate = orgValid && nameValid;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !canCreate) return;
    setBusy(true);
    setError(null);
    let navigationStarted = false;
    try {
      const res = await fetch("/api/repos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orgSlug: orgSlug.trim(), name: name.trim(), description: description.trim(), visibility }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string; orgSlug?: string; name?: string };
      if (res.status === 401) {
        setAuthExpired(true);
        return;
      }
      if (!res.ok) throw new Error(data.error ?? `Could not create repository (${res.status}).`);
      const destination = `/${data.orgSlug ?? orgSlug.trim()}/${data.name ?? name.trim()}`;
      router.push(destination);
      navigationStarted = true;
      fallbackTimer.current = window.setTimeout(() => {
        fallbackTimer.current = null;
        const currentPath = window.location.pathname;
        const repoRouteCommitted = currentPath === destination && Boolean(document.querySelector(".repo-tabs"));
        if (!repoRouteCommitted && (currentPath === "/new" || currentPath === destination)) {
          window.location.assign(destination);
        }
      }, 2_000);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create repository. Check your connection and try again.");
    } finally {
      if (!navigationStarted) setBusy(false);
    }
  }

  if (authExpired) {
    return (
      <div className="new-repo-page">
        <h1>New repository</h1>
        <div className="card new-repo-session-ended">
          <p>Your session ended. Sign in again to create this repository.</p>
          <Link className="btn btn-primary" href="/login?next=%2Fnew">Sign in</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="new-repo-page">
      <Link className="new-repo-back" href="/">← Dashboard</Link>
      <header className="new-repo-heading">
        <div>
          <h1>Create a new repository</h1>
          <p>Choose an owner and name, then decide who can see your code.</p>
        </div>
      </header>

      <div className="new-repo-layout">
        <form className="card new-repo-form" onSubmit={(event) => void submit(event)}>
          <section className="new-repo-section" aria-labelledby="new-repo-name-heading">
            <div className="new-repo-section-heading"><h2 id="new-repo-name-heading">Owner and repository</h2><p>Use a short, memorable name for your project.</p></div>
            <div className="new-repo-name-fields">
              <div className="new-repo-field">
                <label htmlFor="repo-org-slug">Owner (org slug) <span>Required</span></label>
                <input
                  id="repo-org-slug"
                  className="input mono"
                  value={orgSlug}
                  onChange={(event) => { setOrgSlug(event.target.value.toLowerCase()); setError(null); }}
                  placeholder="acme"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={39}
                  pattern="[a-z0-9][a-z0-9\-]{0,38}"
                  title="Use lowercase letters, numbers, and hyphens; start with a letter or number."
                  aria-describedby="repo-owner-help"
                  required
                />
                <p id="repo-owner-help">Existing organizations need your write access. A new slug creates an organization for you.</p>
              </div>
              <span className="new-repo-name-divider" aria-hidden="true">/</span>
              <div className="new-repo-field">
                <label htmlFor="repo-name">Repository name <span>Required</span></label>
                <input
                  id="repo-name"
                  className="input mono"
                  value={name}
                  onChange={(event) => { setName(event.target.value.toLowerCase()); setError(null); }}
                  placeholder="iris"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={39}
                  pattern="[a-z0-9][a-z0-9\-]{0,38}"
                  title="Use lowercase letters, numbers, and hyphens; start with a letter or number."
                  required
                />
              </div>
            </div>
            <div className="new-repo-path-preview" aria-live="polite">
              <span>Repository path</span><code>{orgSlug.trim() || "owner"}/{name.trim() || "repository"}</code>
            </div>
          </section>

          <section className="new-repo-section" aria-labelledby="new-repo-description-heading">
            <div className="new-repo-section-heading"><h2 id="new-repo-description-heading">About this project</h2><p>Help people understand what this project does.</p></div>
            <div className="new-repo-field">
              <label htmlFor="repo-description" className="sr-only">Description</label>
              <textarea id="repo-description" className="input" rows={3} maxLength={350} value={description} onChange={(event) => setDescription(event.target.value)} placeholder="A short summary of your project" />
              <div className="new-repo-description-meta"><span>Optional</span><span>{description.length}/350</span></div>
            </div>
          </section>

          <fieldset className="new-repo-section new-repo-visibility">
            <legend>Visibility <span>Required</span></legend>
            <p className="new-repo-visibility-help">Choose who can view and clone this repository.</p>
            <div className="new-repo-visibility-options">
              <label className={`new-repo-visibility-option ${visibility === "public" ? "is-selected" : ""}`}>
                <input type="radio" name="visibility" value="public" checked={visibility === "public"} onChange={() => setVisibility("public")} />
                <span className="new-repo-visibility-icon"><Globe2 size={16} aria-hidden="true" /></span>
                <span><strong>Public</strong><small>Anyone can view and clone this repository.</small></span>
              </label>
              <label className={`new-repo-visibility-option ${visibility === "private" ? "is-selected" : ""}`}>
                <input type="radio" name="visibility" value="private" checked={visibility === "private"} onChange={() => setVisibility("private")} />
                <span className="new-repo-visibility-icon"><LockKeyhole size={16} aria-hidden="true" /></span>
                <span><strong>Private</strong><small>Only organization members with access can view it.</small></span>
              </label>
            </div>
          </fieldset>

          {error && <div className="new-repo-error" role="alert">{error}</div>}
          <div className="new-repo-submit-row">
            <span><ShieldCheck size={13} aria-hidden="true" /> You can change access and protection settings later.</span>
            <button className="btn btn-primary" type="submit" disabled={busy || !canCreate}>{busy ? "Creating…" : "Create repository"}</button>
          </div>
        </form>

        <aside className="new-repo-tips">
          <div className="card new-repo-tip-card">
            <div className="new-repo-tip-icon"><ShieldCheck size={16} aria-hidden="true" /></div>
            <h2>What happens next?</h2>
            <ul>
              <li><strong>Your repository starts empty</strong><span>Forge creates the repository and protects the default branch.</span></li>
              <li><strong>Push your code</strong><span>Use the Git instructions on the new repository page.</span></li>
              <li><strong>Collaborate</strong><span>Open issues, review changes, and add organization members.</span></li>
            </ul>
          </div>
        </aside>
      </div>
    </div>
  );
}
