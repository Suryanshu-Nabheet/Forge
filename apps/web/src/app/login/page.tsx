"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { safePostLoginPath } from "@/client/auth-redirect";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Two-factor state: after a valid password on a 2FA-enabled account the
  // server responds { totpRequired: true } and we collect the code here.
  const [totpStage, setTotpStage] = useState(false);
  const [code, setCode] = useState("");
  const [recoveryMode, setRecoveryMode] = useState(false);

  const [mode, setMode] = useState<"login" | "register">("login");
  const [name, setName] = useState("");
  const [handle, setHandle] = useState("");

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const path = mode === "login" ? "/api/auth/login" : "/api/auth/register";
      const payload = mode === "login"
        ? totpStage
          ? recoveryMode
            ? { email, password, recoveryCode: code.trim() }
            : { email, password, code: code.trim() }
          : { email, password }
        : { email, password, name, handle };
      const res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; totpRequired?: boolean };
      if (mode === "login" && !totpStage && data.totpRequired) {
        setTotpStage(true);
        setError(null);
        return;
      }
      if (res.ok) {
        const next = new URLSearchParams(window.location.search).get("next");
        router.push(safePostLoginPath(next, window.location.origin));
        router.refresh();
        return;
      }
      setError(data.error ?? "request failed");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-sm mx-auto mt-16">
      <h1 className="text-lg font-semibold mb-4">
        {totpStage ? "Two-factor code" : mode === "login" ? "Sign in" : "Create account"}
      </h1>
      <p className="text-[12px] text-[var(--text-faint)] mb-4 text-center">
        Press <span className="kbd">Ctrl+K / ⌘K</span> anywhere to navigate
      </p>
      <form
        className="card p-5 space-y-4 fade-in"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {totpStage ? (
          <>
            <div>
              <label htmlFor="auth-code" className="text-[13px] text-[var(--text-dim)] block mb-1">
                {recoveryMode ? "Recovery code (one of the codes shown at enrollment)" : "6-digit code from your authenticator"}
              </label>
              <input
                id="auth-code"
                className="input mono"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder={recoveryMode ? "xxxx-xxxx" : "123456"}
                autoComplete="one-time-code"
                autoFocus
              />
            </div>
            {error && <div className="text-[13px] text-[var(--red)]">{error}</div>}
            <button className="btn btn-primary w-full justify-center" disabled={busy || !code.trim()}>
              {busy ? "Verifying…" : "Verify"}
            </button>
            <button type="button" className="btn w-full justify-center" onClick={() => { setRecoveryMode((v) => !v); setError(null); }}>
              {recoveryMode ? "Use an authenticator code instead" : "Use a recovery code instead"}
            </button>
          </>
        ) : (
          <>
            <div>
              <label htmlFor="auth-email" className="text-[13px] text-[var(--text-dim)] block mb-1">Email</label>
              <input id="auth-email" className="input" type="email" autoComplete={mode === "login" ? "username" : "email"} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="ada@acme.dev" />
            </div>
            {mode === "register" && (
              <>
                <div>
                  <label htmlFor="auth-name" className="text-[13px] text-[var(--text-dim)] block mb-1">Name</label>
                  <input id="auth-name" className="input" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Ada Lovelace" />
                </div>
                <div>
                  <label htmlFor="auth-handle" className="text-[13px] text-[var(--text-dim)] block mb-1">Handle</label>
                  <input id="auth-handle" className="input mono" autoComplete="nickname" value={handle} onChange={(e) => setHandle(e.target.value)} placeholder="ada" />
                </div>
              </>
            )}
            <div>
              <label htmlFor="auth-password" className="text-[13px] text-[var(--text-dim)] block mb-1">Password</label>
              <input id="auth-password" className="input" type="password" autoComplete={mode === "login" ? "current-password" : "new-password"} value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
            {error && <div className="text-[13px] text-[var(--red)]">{error}</div>}
            <button className="btn btn-primary w-full justify-center" disabled={busy || !email || !password}>
              {busy ? "Working…" : mode === "login" ? "Sign in" : "Create account"}
            </button>
            <button type="button" className="btn w-full justify-center" onClick={() => { setMode(mode === "login" ? "register" : "login"); setError(null); }}>
              {mode === "login" ? "Need an account? Register" : "Have an account? Sign in"}
            </button>
          </>
        )}
      </form>
    </div>
  );
}
