"use client";

import { useState, useEffect } from "react";
import Link from "next/link";
import { CopyButton } from "@/components/CopyButton";
import { KeyRound, Plus, ShieldCheck, Terminal, Trash2 } from "lucide-react";

type PersonalAccessToken = {
  id: number;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
};

function formatDate(value: string | null) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date);
}

export default function AccountSettingsPanel() {
  const [keys, setKeys] = useState<Array<{ id: number; title: string; fingerprint: string }>>([]);
  const [pats, setPats] = useState<PersonalAccessToken[]>([]);
  const [newPat, setNewPat] = useState<string | null>(null);
  const [patName, setPatName] = useState("");
  const [patAccess, setPatAccess] = useState<"read" | "write">("write");
  const [keyTitle, setKeyTitle] = useState("");
  const [keyBody, setKeyBody] = useState("");
  const [twoFa, setTwoFa] = useState(false);
  const [working, setWorking] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function refresh(signal?: AbortSignal) {
    setError(null);
    try {
      const requestOptions = signal ? { signal } : undefined;
      const responses = await Promise.all([
        fetch("/api/keys", requestOptions),
        fetch("/api/pats", requestOptions),
        fetch("/api/2fa", requestOptions),
      ]);
      if (signal?.aborted) return;
      if (responses.some((res) => res.status === 401)) {
        setAuthRequired(true);
        return;
      }
      const failed = responses.find((res) => !res.ok);
      if (failed) throw new Error(`Could not load account settings (${failed.status}).`);
      const [k, p, t] = await Promise.all(responses.map((res) => res.json())) as [
        { keys?: Array<{ id: number; title: string; fingerprint: string }> },
        { pats?: PersonalAccessToken[] },
        { enabled?: boolean },
      ];
      if (signal?.aborted) return;
      setKeys(k.keys ?? []);
      setPats(p.pats ?? []);
      setTwoFa(Boolean(t.enabled));
      setAuthRequired(false);
      setLoaded(true);
    } catch (e) {
      if (!signal?.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function addKey() {
    if (!keyBody.trim()) return;
    setWorking(true); setError(null);
    try {
      const res = await fetch("/api/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: keyTitle || "untitled", publicKey: keyBody }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string };
      if (res.status === 401) { setAuthRequired(true); return; }
      if (!res.ok) throw new Error(data.error ?? `Could not add SSH key (${res.status}).`);
      setKeyTitle(""); setKeyBody("");
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setWorking(false);
    }
  }

  async function makePat() {
    if (!patName.trim()) return;
    setWorking(true); setError(null);
    try {
      const res = await fetch("/api/pats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: patName, scopes: patAccess === "read" ? ["repo:read"] : ["repo:read", "repo:write"] }),
      });
      const data = await res.json().catch(() => ({})) as { token?: string; error?: string };
      if (res.status === 401) { setAuthRequired(true); return; }
      if (!res.ok) throw new Error(data.error ?? `Could not create token (${res.status}).`);
      setNewPat(data.token ?? null);
      setPatName("");
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setWorking(false);
    }
  }

  async function revoke(kind: "keys" | "pats", id: number) {
    const itemName = kind === "pats" ? pats.find((pat) => pat.id === id)?.name : keys.find((key) => key.id === id)?.title;
    const itemType = kind === "pats" ? "personal access token" : "SSH key";
    if (!window.confirm(`Remove ${itemType}${itemName ? ` “${itemName}”` : ""}? Any connected client using it will stop working.`)) return;
    setWorking(true); setError(null);
    try {
      const res = await fetch(`/api/${kind}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string };
      if (res.status === 401) { setAuthRequired(true); return; }
      if (!res.ok) throw new Error(data.error ?? `Could not remove item (${res.status}).`);
      if (kind === "pats") setNewPat(null);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setWorking(false);
    }
  }

  if (loading) return <div className="max-w-3xl" aria-live="polite"><h1 className="text-2xl font-semibold mb-2">Account settings</h1><p className="text-[13px] text-[var(--text-dim)]">Loading security and access settings…</p></div>;
  if (authRequired) {
    return (
      <div className="max-w-3xl">
        <h1 className="text-2xl font-semibold mb-2">Account settings</h1>
        <p className="text-[13px] text-[var(--text-dim)] mb-5">Manage the keys, tokens, and sign-in protection for your Forge account.</p>
        <div className="card p-5">
          <p className="text-[13px] text-[var(--text-dim)] mb-4">Your session ended. Sign in again to continue managing your account.</p>
          <Link className="btn btn-primary" href="/login?next=%2Fsettings">Sign in</Link>
        </div>
      </div>
    );
  }
  if (!loaded) {
    return (
      <div className="max-w-3xl">
        <h1 className="text-2xl font-semibold mb-2">Account settings</h1>
        <p className="text-[13px] text-[var(--text-dim)] mb-5">Manage the keys, tokens, and sign-in protection for your Forge account.</p>
        <div className="card p-5 space-y-3">
          <p className="text-[13px] text-[var(--red)]" role="alert">{error ?? "Could not load account settings."}</p>
          <button className="btn" onClick={() => { setLoading(true); void refresh(); }}>Try again</button>
        </div>
      </div>
    );
  }

  return (
    <div className="account-settings max-w-3xl">
      <header className="account-settings-heading">
        <div>
          <h1>Account settings</h1>
          <p>Manage sign-in protection and credentials used by Git clients and automation.</p>
        </div>
      </header>

      {error && <div className="account-settings-error" role="alert">{error}</div>}

      <TwoFaPanel enabled={twoFa} onChanged={() => void refresh()} onAuthExpired={() => setAuthRequired(true)} />

      <section className="account-settings-section" aria-labelledby="ssh-keys-heading">
        <div className="account-settings-section-heading">
          <div className="account-settings-section-icon"><Terminal size={17} aria-hidden="true" /></div>
          <div><h2 id="ssh-keys-heading">SSH keys</h2><p>Connect to Git over SSH without entering your password each time.</p></div>
          <span className="account-settings-count">{keys.length} {keys.length === 1 ? "key" : "keys"}</span>
        </div>
        <div className="card account-settings-card">
          {keys.length === 0 ? (
            <div className="account-settings-empty">
              <KeyRound size={18} aria-hidden="true" />
              <div><strong>No SSH keys added</strong><p>Add the public key from your computer to use SSH clone and push URLs.</p></div>
            </div>
          ) : (
            <div className="account-settings-list">
              {keys.map((key) => (
                <div key={key.id} className="account-settings-row">
                  <div className="account-settings-row-icon"><KeyRound size={16} aria-hidden="true" /></div>
                  <div className="account-settings-row-main"><strong>{key.title}</strong><code>{key.fingerprint}</code></div>
                  <button className="btn account-settings-danger" disabled={working} onClick={() => void revoke("keys", key.id)}><Trash2 size={14} aria-hidden="true" />Remove</button>
                </div>
              ))}
            </div>
          )}
          <form className="account-settings-form" onSubmit={(event) => { event.preventDefault(); void addKey(); }}>
            <div className="account-settings-form-title"><Plus size={15} aria-hidden="true" /><strong>Add an SSH key</strong></div>
            <p className="account-settings-help">Paste a <strong>public</strong> key such as <code>ssh-ed25519 …</code>. Never paste your private key here.</p>
            <label htmlFor="ssh-key-title">Title</label>
            <input id="ssh-key-title" className="input" placeholder="e.g. Work laptop" value={keyTitle} onChange={(e) => setKeyTitle(e.target.value)} maxLength={100} />
            <label htmlFor="ssh-key-body">Public key</label>
            <textarea id="ssh-key-body" className="input mono text-[12px]" rows={3} placeholder="ssh-ed25519 AAAA… device@example" value={keyBody} onChange={(e) => setKeyBody(e.target.value)} required />
            <div className="account-settings-form-actions"><span>Keys are tied to your account and can be removed at any time.</span><button className="btn btn-primary" type="submit" disabled={working || !keyBody.trim()}>{working ? "Saving…" : "Add SSH key"}</button></div>
          </form>
        </div>
      </section>

      <section className="account-settings-section" aria-labelledby="pat-heading">
        <div className="account-settings-section-heading">
          <div className="account-settings-section-icon"><KeyRound size={17} aria-hidden="true" /></div>
          <div><h2 id="pat-heading">Personal access tokens</h2><p>Use a token for HTTPS Git access and scripts that call Forge.</p></div>
          <span className="account-settings-count">{pats.length} {pats.length === 1 ? "token" : "tokens"}</span>
        </div>
        <div className="card account-settings-card">
          {pats.length === 0 ? (
            <div className="account-settings-empty">
              <KeyRound size={18} aria-hidden="true" />
              <div><strong>No personal access tokens</strong><p>Create a token for a Git client or automation that needs access to your repositories.</p></div>
            </div>
          ) : (
            <div className="account-settings-list">
              {pats.map((pat) => {
                const created = formatDate(pat.createdAt);
                const lastUsed = formatDate(pat.lastUsedAt);
                const expires = formatDate(pat.expiresAt);
                return (
                  <div key={pat.id} className="account-settings-row account-settings-token-row">
                    <div className="account-settings-row-icon"><KeyRound size={16} aria-hidden="true" /></div>
                    <div className="account-settings-row-main">
                      <div className="account-settings-token-title"><strong>{pat.name}</strong><code>{pat.prefix}…</code></div>
                      <div className="account-settings-scopes">{pat.scopes.map((scope) => <span key={scope}>{scope === "repo:read" ? "Repository read" : scope === "repo:write" ? "Repository write" : scope}</span>)}</div>
                      <p className="account-settings-token-meta">{created ? `Created ${created}` : "Creation date unavailable"} <span aria-hidden="true">·</span> {lastUsed ? `Last used ${lastUsed}` : "Not used yet"} <span aria-hidden="true">·</span> {expires ? `Expires ${expires}` : "No expiration"}</p>
                    </div>
                    <button className="btn account-settings-danger" disabled={working} onClick={() => void revoke("pats", pat.id)}><Trash2 size={14} aria-hidden="true" />Revoke</button>
                  </div>
                );
              })}
            </div>
          )}
          {newPat && (
            <div className="account-settings-token-created" role="status">
              <div><strong>Token created</strong><p>Copy it now. Forge will only show the full token once.</p><code>{newPat}</code></div>
              <CopyButton value={newPat} label="Copy token" />
            </div>
          )}
          <form className="account-settings-form" onSubmit={(event) => { event.preventDefault(); void makePat(); }}>
            <div className="account-settings-form-title"><Plus size={15} aria-hidden="true" /><strong>Create a token</strong></div>
            <p className="account-settings-help">Choose the smallest access level this token needs. You can revoke it here at any time.</p>
            <div className="account-settings-token-create-fields">
              <div className="account-settings-field">
                <label htmlFor="pat-name">Token name</label>
                <input id="pat-name" className="input" placeholder="e.g. Laptop, CI deploy" value={patName} onChange={(e) => setPatName(e.target.value)} maxLength={100} required />
              </div>
              <div className="account-settings-field">
                <label htmlFor="pat-access">Repository access</label>
                <select id="pat-access" className="input" value={patAccess} onChange={(e) => setPatAccess(e.target.value as "read" | "write")}>
                  <option value="read">Read only</option>
                  <option value="write">Read and write</option>
                </select>
              </div>
            </div>
            <div className="account-settings-form-actions"><span>New tokens are shown once and do not expire automatically.</span><button className="btn btn-primary" type="submit" disabled={working || !patName.trim()}>{working ? "Generating…" : "Generate token"}</button></div>
          </form>
        </div>
      </section>
    </div>
  );
}

function TwoFaPanel({ enabled, onChanged, onAuthExpired }: { enabled: boolean; onChanged: () => void; onAuthExpired: () => void }) {
  const [stage, setStage] = useState<"idle" | "enrolling" | "rotating" | "recovery">("idle");
  const [secret, setSecret] = useState("");
  const [otpauthUrl, setOtpauthUrl] = useState("");
  const [code, setCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [recoveryRotated, setRecoveryRotated] = useState(false);
  const [disableCode, setDisableCode] = useState("");
  const [disableWithRecovery, setDisableWithRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function post(body: Record<string, unknown>) {
    const res = await fetch("/api/2fa", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.status === 401) onAuthExpired();
    if (!res.ok) throw new Error((data.error as string) ?? "request failed");
    return data;
  }

  async function enroll() {
    setBusy(true); setError(null);
    try {
      const data = await post({ action: "enroll" });
      setSecret(String(data.secret ?? ""));
      setOtpauthUrl(String(data.url ?? ""));
      setStage("enrolling");
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  async function confirm() {
    setBusy(true); setError(null);
    try {
      const data = await post({ action: "confirm", code, secret });
      setRecoveryCodes((data.recoveryCodes as string[]) ?? []);
      setRecoveryRotated(false);
      setStage("recovery");
      setCode("");
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  async function rotateRecoveryCodes() {
    setBusy(true); setError(null);
    try {
      const data = await post({ action: "rotate-recovery-codes", code });
      setRecoveryCodes((data.recoveryCodes as string[]) ?? []);
      setRecoveryRotated(true);
      setStage("recovery");
      setCode("");
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  async function disable() {
    setBusy(true); setError(null);
    try {
      await post({ action: "disable", ...(disableWithRecovery ? { recoveryCode: disableCode } : { code: disableCode }) });
      setDisableCode("");
      setDisableWithRecovery(false);
      setStage("idle");
      onChanged();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  return (
    <section className="account-settings-section" aria-labelledby="twofa-heading">
      <div className="account-settings-section-heading">
        <div className="account-settings-section-icon is-green"><ShieldCheck size={17} aria-hidden="true" /></div>
        <div><h2 id="twofa-heading">Two-factor authentication</h2><p>Add a one-time code to protect sign-ins to your account.</p></div>
        <span className={`account-settings-status ${enabled ? "is-enabled" : ""}`}><span aria-hidden="true" />{enabled ? "Enabled" : "Not enabled"}</span>
      </div>
      <div className="card account-settings-twofa">
        {error && <div className="account-settings-error" role="alert">{error}</div>}

        {enabled && stage === "idle" && (
          <div className="account-settings-twofa-action">
            <p>
              <strong>{disableWithRecovery ? "Use a recovery code" : "Authenticator app connected"}</strong>
              <span>{disableWithRecovery
                ? "Enter one unused recovery code. Disabling 2FA invalidates the remaining codes."
                : "Enter a current code from your authenticator app to turn this off."}</span>
            </p>
            <div className="account-settings-twofa-controls">
              <div className="account-settings-inline-form">
                <label htmlFor="twofa-disable-code" className="sr-only">
                  {disableWithRecovery ? "Recovery code to disable two-factor authentication" : "Authenticator code to disable two-factor authentication"}
                </label>
                <input
                  id="twofa-disable-code"
                  className="input mono"
                  placeholder={disableWithRecovery ? "xxxx-xxxx" : "6-digit code"}
                  value={disableCode}
                  onChange={(e) => setDisableCode(e.target.value)}
                  autoComplete={disableWithRecovery ? "off" : "one-time-code"}
                  inputMode={disableWithRecovery ? "text" : "numeric"}
                  maxLength={disableWithRecovery ? 9 : 6}
                />
                <button
                  className="btn account-settings-danger"
                  disabled={busy || (disableWithRecovery ? !/^[a-f\d]{4}-[a-f\d]{4}$/i.test(disableCode.trim()) : !/^\d{6}$/.test(disableCode))}
                  onClick={disable}
                >{busy ? "Working…" : "Disable"}</button>
              </div>
              <button
                className="account-settings-mode-switch"
                type="button"
                disabled={busy}
                onClick={() => { setDisableWithRecovery((value) => !value); setDisableCode(""); setError(null); }}
              >{disableWithRecovery ? "Use an authenticator code instead" : "Lost access? Use a recovery code"}</button>
            </div>
            <div className="account-settings-twofa-controls">
              <p><strong>Recovery codes</strong><span>Replace all unused codes if your saved codes may have been exposed.</span></p>
              <button className="btn" type="button" onClick={() => { setCode(""); setError(null); setStage("rotating"); }}>Regenerate recovery codes</button>
            </div>
          </div>
        )}

        {!enabled && stage === "idle" && (
          <div className="account-settings-twofa-action">
            <p><strong>Protect your account with an authenticator app</strong><span>Use any TOTP app, then save your recovery codes in a safe place.</span></p>
            <button className="btn btn-primary" disabled={busy} onClick={enroll}>{busy ? "Setting up…" : "Enable 2FA"}</button>
          </div>
        )}

        {stage === "enrolling" && (
          <div className="account-settings-twofa-setup">
            <div><strong>1. Add this account to your authenticator</strong><p>Scan the QR code if your app supports it, or enter the setup key manually.</p></div>
            <div className="account-settings-secret"><code>{secret}</code><CopyButton value={secret} label="Copy setup key" /></div>
            {otpauthUrl && <details className="account-settings-otpauth"><summary>Show setup link</summary><div><code>{otpauthUrl}</code><CopyButton value={otpauthUrl} label="Copy link" /></div></details>}
            <form className="account-settings-confirm" onSubmit={(event) => { event.preventDefault(); void confirm(); }}>
              <label htmlFor="twofa-confirm-code"><strong>2. Confirm the setup</strong><span>Enter the current 6-digit code from the app.</span></label>
              <div className="account-settings-inline-form">
                <input id="twofa-confirm-code" aria-label="Authenticator code to confirm setup" className="input mono" placeholder="6-digit code" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" inputMode="numeric" maxLength={6} required />
                <button className="btn btn-primary" disabled={busy || !/^\d{6}$/.test(code)} type="submit">{busy ? "Confirming…" : "Confirm & enable"}</button>
                <button className="btn" disabled={busy} type="button" onClick={() => setStage("idle")}>Cancel</button>
              </div>
            </form>
          </div>
        )}

        {stage === "rotating" && (
          <div className="account-settings-twofa-setup">
            <div><strong>Regenerate recovery codes</strong><p>This replaces every existing recovery code. Enter a current authenticator code to confirm.</p></div>
            <form className="account-settings-confirm" onSubmit={(event) => { event.preventDefault(); void rotateRecoveryCodes(); }}>
              <label htmlFor="twofa-rotate-code"><strong>Authenticator code</strong><span>Use the current 6-digit code from your authenticator app.</span></label>
              <div className="account-settings-inline-form">
                <input id="twofa-rotate-code" aria-label="Authenticator code to regenerate recovery codes" className="input mono" placeholder="6-digit code" value={code} onChange={(event) => setCode(event.target.value)} autoComplete="one-time-code" inputMode="numeric" maxLength={6} required />
                <button className="btn btn-primary" disabled={busy || !/^\d{6}$/.test(code)} type="submit">{busy ? "Regenerating…" : "Regenerate codes"}</button>
                <button className="btn" disabled={busy} type="button" onClick={() => { setStage("idle"); setCode(""); setError(null); }}>Cancel</button>
              </div>
            </form>
          </div>
        )}

        {stage === "recovery" && (
          <div className="account-settings-recovery">
            <div className="account-settings-success"><ShieldCheck size={17} aria-hidden="true" /><strong>{recoveryRotated ? "Recovery codes were regenerated." : "Two-factor authentication is now enabled."}</strong></div>
            <div><strong>Save your recovery codes</strong><p>{recoveryRotated ? "All previous codes are invalid. These codes are shown once; save them somewhere safe." : "Each code works once if you lose access to your authenticator. They will not be shown again."}</p></div>
            <div className="account-settings-recovery-codes">{recoveryCodes.map((recoveryCode) => <code key={recoveryCode}>{recoveryCode}</code>)}</div>
            <div className="account-settings-recovery-actions"><CopyButton value={recoveryCodes.join("\n")} label="Copy recovery codes" /><button className="btn btn-primary" onClick={() => { setStage("idle"); setRecoveryCodes([]); onChanged(); }}>Done</button></div>
          </div>
        )}
      </div>
    </section>
  );
}
