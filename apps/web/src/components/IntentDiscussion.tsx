"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { MessageCircle, Reply, Send } from "lucide-react";
import { Markdown } from "@/components/Markdown";

export interface IntentComment {
  id: number;
  body: string;
  inReplyTo: number | null;
  authorHandle: string | null;
  authorName: string | null;
  createdAt: string;
}

export function IntentDiscussion({ org, repo, number, initial, canComment, signInHref }: {
  org: string; repo: string; number: number; initial: IntentComment[]; canComment: boolean; signInHref?: string;
}) {
  const issueKey = `${org}/${repo}#${number}`;
  const [postedComments, setPostedComments] = useState<{ issueKey: string; comments: IntentComment[] } | null>(null);
  const localComments = postedComments?.issueKey === issueKey ? postedComments.comments : [];
  const initialIds = new Set(initial.map((comment) => comment.id));
  const comments = initial.concat(localComments.filter((comment) => !initialIds.has(comment.id)));
  const topLevel = comments.filter((comment) => comment.inReplyTo === null);
  const replies = (id: number) => comments.filter((comment) => comment.inReplyTo === id);
  const onPosted = (comment: IntentComment) => {
    setPostedComments((current) => {
      const existing = current?.issueKey === issueKey ? current.comments : [];
      if (initialIds.has(comment.id) || existing.some((item) => item.id === comment.id)) return current;
      return { issueKey, comments: [...existing, comment] };
    });
  };

  return (
    <section className="intent-discussion" aria-labelledby="intent-discussion-heading">
      <header className="intent-discussion-heading">
        <div className="intent-discussion-heading-icon"><MessageCircle size={16} aria-hidden="true" /></div>
        <h2 id="intent-discussion-heading">Discussion</h2>
        <span aria-live="polite" aria-atomic="true">{comments.length} {comments.length === 1 ? "comment" : "comments"}</span>
      </header>

      {topLevel.length === 0 ? (
        <div className="intent-discussion-empty"><MessageCircle size={17} aria-hidden="true" /><p>No comments yet. Share a question, update, or next step.</p></div>
      ) : (
        <div className="intent-discussion-threads">
          {topLevel.map((comment) => (
            <article key={comment.id} className="intent-comment">
              <CommentHeader comment={comment} />
              <Markdown text={comment.body} className="intent-comment-body" />
              {replies(comment.id).length > 0 && (
                <div className="intent-comment-replies">
                  {replies(comment.id).map((reply) => (
                    <article key={reply.id} className="intent-comment-reply">
                      <CommentHeader comment={reply} isReply />
                      <Markdown text={reply.body} className="intent-comment-body" />
                    </article>
                  ))}
                </div>
              )}
              {canComment && <IntentCommentComposer org={org} repo={repo} number={number} inReplyTo={comment.id} onPosted={onPosted} signInHref={signInHref} />}
            </article>
          ))}
        </div>
      )}

      {canComment ? <IntentCommentComposer org={org} repo={repo} number={number} onPosted={onPosted} signInHref={signInHref} /> : (
        <div className="intent-discussion-permission">
          <MessageCircle size={15} aria-hidden="true" />
          <p>You need repository write access to join this discussion.</p>
          {signInHref && <a className="btn" href={signInHref}>Sign in to comment</a>}
        </div>
      )}
    </section>
  );
}

function CommentHeader({ comment, isReply = false }: { comment: IntentComment; isReply?: boolean }) {
  const author = comment.authorName ?? (comment.authorHandle ? `@${comment.authorHandle}` : "Deleted user");
  const date = new Date(comment.createdAt);
  const dateLabel = Number.isNaN(date.getTime()) ? "Date unavailable" : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);

  return (
    <header className="intent-comment-header">
      <span className="intent-comment-avatar" aria-hidden="true">{author === "Deleted user" ? "?" : author.slice(0, 1).toUpperCase()}</span>
      <div className="intent-comment-author-line">
        {comment.authorHandle ? <a href={`/u/${comment.authorHandle}`}>{author}</a> : <strong>{author}</strong>}
        {isReply && <span>replied</span>}
        <span aria-hidden="true">·</span>
        <time dateTime={comment.createdAt}>{dateLabel}</time>
      </div>
    </header>
  );
}

function IntentCommentComposer({ org, repo, number, inReplyTo, onPosted, signInHref }: {
  org: string; repo: string; number: number; inReplyTo?: number; onPosted: (comment: IntentComment) => void; signInHref?: string;
}) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(inReplyTo === undefined);
  const reply = inReplyTo !== undefined;
  const inputId = reply ? `intent-reply-${inReplyTo}` : "intent-comment-body";
  const label = reply ? "Write a reply" : "Write a comment";

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!text.trim() || busy || sessionExpired) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/${org}/${repo}/issues/${number}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: text.trim(), ...(reply ? { inReplyTo } : {}) }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string; comment?: IntentComment };
      if (res.status === 401) {
        setSessionExpired(true);
        setError("Your session ended. This comment was not saved.");
        return;
      }
      if (!res.ok) throw new Error(data.error ?? `Could not post comment (${res.status}).`);
      if (!data.comment) throw new Error("The comment was saved, but the server did not return it. Refresh the page to see it.");
      onPosted(data.comment);
      setText("");
      if (reply) setOpen(false);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not post comment. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  if (reply && !open) {
    return <button className="intent-reply-trigger" type="button" onClick={() => setOpen(true)}><Reply size={13} aria-hidden="true" />Reply</button>;
  }

  return (
    <form className={`intent-comment-composer ${reply ? "is-reply" : ""}`} onSubmit={(event) => void submit(event)}>
      <label htmlFor={inputId}>{label}</label>
      <textarea
        id={inputId}
        className="input"
        rows={reply ? 2 : 4}
        value={text}
        onChange={(event) => { setText(event.target.value); setError(null); }}
        placeholder={reply ? "Write a reply…" : "Leave a comment…"}
        maxLength={20000}
        required
      />
      {error && <div className="intent-comment-error" role="alert">
        {error}{sessionExpired && signInHref && <> <a href={signInHref}>Sign in to continue</a>.</>}
      </div>}
      <div className="intent-comment-composer-footer">
        <span>Markdown supported · {text.length}/20,000</span>
        <div>
          {reply && <button className="btn" type="button" disabled={busy} onClick={() => { setOpen(false); setText(""); setError(null); }}>Cancel</button>}
          <button className="btn btn-primary" type="submit" disabled={busy || sessionExpired || !text.trim()}>
            <Send size={13} aria-hidden="true" />{busy ? "Posting…" : reply ? "Post reply" : "Comment"}
          </button>
        </div>
      </div>
    </form>
  );
}
