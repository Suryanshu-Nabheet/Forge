"use client";

import { useState, type FormEvent } from "react";
import { useRouter, useParams } from "next/navigation";
import { CircleDot, FileText, Lightbulb, Sparkles } from "lucide-react";

type IntentKind = "issue" | "spec" | "intent";

const kinds: Array<{ value: IntentKind; title: string; description: string; Icon: typeof CircleDot }> = [
  { value: "issue", title: "Issue", description: "Report a bug or request a change.", Icon: CircleDot },
  { value: "intent", title: "Intent", description: "Track a task or outcome through implementation.", Icon: Lightbulb },
  { value: "spec", title: "Spec", description: "Describe requirements, constraints, and acceptance criteria.", Icon: FileText },
];

export default function NewIntentPage() {
  const router = useRouter();
  const { org: orgSlug, repo: repoName } = useParams<{ org: string; repo: string }>();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [kind, setKind] = useState<IntentKind>("issue");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!title.trim() || busy) return;
    setBusy(true);
    setError(null);
    let navigating = false;
    try {
      const res = await fetch(`/api/${orgSlug}/${repoName}/issues`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: title.trim(), description: description.trim(), kind }),
      });
      const data = await res.json().catch(() => ({})) as { number?: number; error?: string };
      if (!res.ok) throw new Error(data.error ?? `Could not create this ${kind} (${res.status}).`);
      if (!Number.isInteger(data.number)) throw new Error("Forge created the item but did not return its number. Reload the issue list to find it.");
      // Keep the outgoing form from interrupting navigation; RepoTabs applies
      // this count change after the destination route has committed.
      navigating = true;
      const destination = `/${orgSlug}/${repoName}/issues/${data.number}`;
      const currentCount = Number(document.querySelector<HTMLElement>(".repo-tabs")?.dataset.issueCount ?? "0");
      try {
        sessionStorage.setItem(`forge:pending-issue-count:${destination}`, String(currentCount + 1));
      } catch {
        // Navigation still succeeds when browser storage is unavailable.
      }
      router.push(destination);
      window.dispatchEvent(new CustomEvent("forge:repo-navigation-started", {
        detail: { org: orgSlug, repo: repoName, href: destination },
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create this item. Check your connection and try again.");
    } finally {
      if (!navigating) setBusy(false);
    }
  }

  const selectedKind = kinds.find((option) => option.value === kind)!;

  return (
    <div className="new-intent-page">
      <a className="new-intent-back" href={`/${orgSlug}/${repoName}/issues`}>← Back to issues</a>
      <header className="new-intent-heading">
        <div>
          <p className="new-intent-eyebrow">{orgSlug}/{repoName}</p>
          <h1>Create a new {selectedKind.title.toLowerCase()}</h1>
          <p>Describe the work clearly. You can add labels, an assignee, and a plan after creating it.</p>
        </div>
      </header>

      <div className="new-intent-layout">
        <form className="card new-intent-form" onSubmit={(event) => void submit(event)}>
          {error && <div className="new-intent-error" role="alert">{error}</div>}

          <div className="new-intent-field">
            <div className="new-intent-label-row">
              <label htmlFor="new-intent-title">Title <span>Required</span></label>
              <span className="new-intent-counter">{title.length}</span>
            </div>
            <input
              id="new-intent-title"
              className="input"
              value={title}
              onChange={(event) => { setTitle(event.target.value); setError(null); }}
              placeholder="Rate-limit the auth endpoint"
              maxLength={200}
              autoFocus
              required
              aria-describedby="new-intent-title-help"
            />
            <p id="new-intent-title-help">Use a short title that describes the change or problem.</p>
          </div>

          <div className="new-intent-field">
            <div className="new-intent-label-row"><label htmlFor="new-intent-description">Description</label><span className="new-intent-optional">Optional</span></div>
            <textarea
              id="new-intent-description"
              className="input"
              rows={8}
              value={description}
              onChange={(event) => { setDescription(event.target.value); setError(null); }}
              placeholder="What should happen, why, constraints, acceptance criteria…"
              aria-describedby="new-intent-description-help"
            />
            <p id="new-intent-description-help">Add steps to reproduce, context, or acceptance criteria. Markdown is supported.</p>
          </div>

          <fieldset className="new-intent-kind-fieldset">
            <legend>Choose a type</legend>
            <p className="new-intent-kind-hint">Pick the type that best describes the work. You can change details later.</p>
            <div className="new-intent-kind-options">
              {kinds.map(({ value, title: optionTitle, description: optionDescription, Icon }) => (
                <label key={value} className={`new-intent-kind-option ${kind === value ? "is-selected" : ""}`}>
                  <input type="radio" name="intent-kind" value={value} checked={kind === value} onChange={() => setKind(value)} />
                  <span className="new-intent-kind-icon"><Icon size={16} aria-hidden="true" /></span>
                  <span className="new-intent-kind-copy"><strong>{optionTitle}</strong><span>{optionDescription}</span></span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="new-intent-submit-row">
            <span>{kind === "intent" ? <><Sparkles size={13} aria-hidden="true" /> A plan can be drafted after creation.</> : "You can edit this item after creation."}</span>
            <button className="btn btn-primary" type="submit" disabled={busy || !title.trim()}>
              {busy ? "Creating…" : `Create ${selectedKind.title.toLowerCase()}`}
            </button>
          </div>
        </form>

        <aside className="new-intent-tips">
          <div className="card new-intent-tip-card">
            <div className="new-intent-tip-icon"><Lightbulb size={17} aria-hidden="true" /></div>
            <h2>Include these details</h2>
            <ul>
              <li><strong>State the goal</strong><span>What should change when this work is done?</span></li>
              <li><strong>Include context</strong><span>Add steps to reproduce or explain why it matters.</span></li>
              <li><strong>Make it testable</strong><span>Describe how you will know the result is correct.</span></li>
            </ul>
          </div>
          <div className="new-intent-triage-note"><Sparkles size={14} aria-hidden="true" /><p>Forge can suggest labels from the title and description. You can review and edit them later.</p></div>
        </aside>
      </div>
    </div>
  );
}
