"use client";

// Organization access panel: list roles; admins can add, change, and remove members.

import { useCallback, useEffect, useState } from "react";
import type { OrgMemberRole } from "@forge/db";

interface Member {
  id: number;
  userId: number;
  role: OrgMemberRole;
  name: string;
  handle: string;
  isOwner: boolean;
}

export function OrgMembers({ org, you }: { org: string; you: string }) {
  const [members, setMembers] = useState<Member[]>([]);
  const [handle, setHandle] = useState("");
  const [newRole, setNewRole] = useState<OrgMemberRole>("write");
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  const signInHref = `/login?next=${encodeURIComponent(`/${org}`)}`;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/orgs/${org}/members`);
      const data = (await res.json().catch(() => null)) as { members?: unknown; error?: string } | null;
      if (res.status === 401) {
        setSessionExpired(true);
        setLoadError("Your session ended. Sign in to reload organization members.");
        return;
      }
      if (!res.ok) throw new Error(data?.error ?? `Could not load members (${res.status}).`);
      if (!data || !Array.isArray(data.members)) throw new Error("Could not load the organization member list.");
      setMembers(data.members as Member[]);
      setLoadError(null);
    } catch (cause) {
      setLoadError(cause instanceof Error ? cause.message : "Could not load the organization member list.");
    } finally {
      setLoading(false);
    }
  }, [org]);
  useEffect(() => { void load(); }, [load]);

  async function add() {
    setBusy(true); setError(null);
    try {
      const res = await fetch(`/api/orgs/${org}/members`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ handle, role: newRole }),
      });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (res.status === 401) {
        setSessionExpired(true);
        setError("Your session ended. The member was not added.");
        return;
      }
      if (!res.ok) throw new Error(data?.error ?? `failed (${res.status})`);
      setHandle("");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  }

  async function changeRole(userId: number, role: OrgMemberRole) {
    setBusy(true); setError(null);
    try {
      const res = await fetch(`/api/orgs/${org}/members`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, role }),
      });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (res.status === 401) {
        setSessionExpired(true);
        setError("Your session ended. The member role was not changed.");
        return;
      }
      if (!res.ok) throw new Error(data?.error ?? `failed (${res.status})`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  }

  async function remove(userId: number, handle: string) {
    if (!window.confirm(`Remove @${handle} from ${org}? This revokes their access to this organization.`)) return;
    setBusy(true); setError(null);
    try {
      const res = await fetch(`/api/orgs/${org}/members`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId }),
      });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (res.status === 401) {
        setSessionExpired(true);
        setError("Your session ended. The member was not removed.");
        return;
      }
      if (!res.ok) throw new Error(data?.error ?? `failed (${res.status})`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  }

  const isAdmin = you === "admin";

  return (
    <section className="mt-8" aria-labelledby="org-members-heading">
      <div className="flex items-baseline justify-between mb-2">
        <h2 id="org-members-heading" className="text-[15px] font-semibold">Members</h2>
        <span className="text-xs text-[var(--text-faint)]">{loading ? "…" : loadError ? "—" : members.length}</span>
      </div>
      {loading ? (
        <div className="card p-4 text-[13px] text-[var(--text-dim)]" role="status">Loading organization members…</div>
      ) : loadError ? (
        <div className="card p-4 flex items-center justify-between gap-3 flex-wrap">
          <p className="text-[13px] text-[var(--red)]" role="alert">
            {loadError}{sessionExpired && <> <a className="underline" href={signInHref}>Sign in to continue</a></>}
          </p>
          {!sessionExpired && <button className="btn text-xs" disabled={busy} onClick={() => void load()}>Retry loading members</button>}
        </div>
      ) : members.length === 0 ? (
        <div className="card p-4 text-[13px] text-[var(--text-dim)]">No organization members yet.</div>
      ) : (
        <div className="card divide-y">
          {members.map((m) => (
            <div key={m.userId} className="px-4 py-2.5 flex items-center gap-3">
              <span className="text-[13px] font-medium">{m.name}</span>
              <span className="mono text-xs text-[var(--text-faint)]">@{m.handle}</span>
              <span className={`text-[10px] uppercase tracking-wide border rounded-full px-1.5 py-px ${
                m.role === "admin" ? "border-[var(--purple)] text-[var(--purple)]" : "border-[var(--border-strong)] text-[var(--text-faint)]"
              }`}>{m.isOwner ? "admin · owner" : m.role}</span>
              <span className="flex-1" />
              {isAdmin && !m.isOwner && (
                <>
                  <label className="sr-only" htmlFor={`member-role-${m.userId}`}>Role for @{m.handle}</label>
                  <select
                    id={`member-role-${m.userId}`}
                    className="input !w-auto !py-1 text-xs"
                    value={m.role}
                    disabled={busy || sessionExpired}
                    onChange={(e) => void changeRole(m.userId, e.target.value as OrgMemberRole)}
                  >
                    <option value="read">Read</option>
                    <option value="write">Write</option>
                    <option value="admin">Admin</option>
                  </select>
                  <button className="btn text-xs" disabled={busy || sessionExpired} onClick={() => void remove(m.userId, m.handle)}>Remove</button>
                </>
              )}
            </div>
          ))}
        </div>
      )}
      {isAdmin && !loading && !loadError && (
        <div className="card p-4 mt-3 flex gap-2 items-center">
          <label className="sr-only" htmlFor="new-member-handle">Member handle</label>
          <input
            id="new-member-handle"
            className="input"
            placeholder="Add member by handle (e.g. grace)"
            value={handle}
            disabled={sessionExpired}
            onChange={(e) => setHandle(e.target.value)}
          />
          <label className="sr-only" htmlFor="new-member-role">New member role</label>
          <select
            id="new-member-role"
            className="input !w-auto text-xs"
            value={newRole}
            disabled={busy || sessionExpired}
            onChange={(e) => setNewRole(e.target.value as OrgMemberRole)}
          >
            <option value="read">Read</option>
            <option value="write">Write</option>
            <option value="admin">Admin</option>
          </select>
          <button className="btn btn-primary text-xs" disabled={busy || sessionExpired || !handle.trim()} onClick={() => void add()}>
            {busy ? "…" : "Add member"}
          </button>
        </div>
      )}
      {error && (
        <div className="text-[13px] text-[var(--red)] mt-2" role="alert">
          {error}{sessionExpired && <> <a className="underline" href={signInHref}>Sign in to continue</a></>}
        </div>
      )}
    </section>
  );
}
