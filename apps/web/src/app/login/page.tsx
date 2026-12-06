"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, Eye, EyeOff, GitBranch, GitPullRequest, ShieldCheck } from "lucide-react";
import { ForgeMark } from "@/components/ForgeBrand";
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
  const [showPassword, setShowPassword] = useState(false);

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
    <div className="auth-page">
      <section className="auth-pitch" aria-label="About Forge">
        <div className="auth-pitch-brand"><ForgeMark size={34} /><span>Forge</span></div>
        <span className="auth-pitch-eyebrow">Code collaboration, made clear</span>
        <h1>Build together.<br />Ship with confidence.</h1>
        <p>Keep code, review, and planned work connected from the first branch to the final merge.</p>
        <div className="auth-feature-list">
          <div><span><GitBranch size={16} aria-hidden="true" /></span><strong>Track every branch and commit</strong></div>
          <div><span><GitPullRequest size={16} aria-hidden="true" /></span><strong>Review changes with your team</strong></div>
          <div><span><ShieldCheck size={16} aria-hidden="true" /></span><strong>Protect accounts with two-factor sign-in</strong></div>
        </div>
      </section>

      <section className="auth-form-area">
      <form
        className="auth-card card fade-in"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="auth-card-heading">
          <span className="auth-card-mark"><ForgeMark size={22} /></span>
          <div>
            <h2>{totpStage ? "Two-factor code" : mode === "login" ? "Sign in to Forge" : "Create your account"}</h2>
            <p>{totpStage ? "Enter a code to finish signing in." : mode === "login" ? "Continue to your repositories and review work." : "Set up your account to start collaborating."}</p>
          </div>
        </div>
        {totpStage ? (
          <>
            <div className="auth-field">
              <label htmlFor="auth-code">
                {recoveryMode ? "Recovery code (one of the codes shown at enrollment)" : "6-digit code from your authenticator"}
              </label>
              <input
                id="auth-code"
                className="input mono"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\s/g, ""))}
                placeholder={recoveryMode ? "xxxx-xxxx" : "123456"}
                autoComplete="one-time-code"
                required
                autoFocus
              />
            </div>
            {error && <div className="auth-error" role="alert">{error}</div>}
            <button className="btn btn-primary auth-submit" disabled={busy || !code.trim()}>
              {busy ? "Verifying…" : "Verify"}
              {!busy && <ArrowRight size={15} aria-hidden="true" />}
            </button>
            <button type="button" className="btn auth-secondary" onClick={() => { setRecoveryMode((v) => !v); setError(null); }}>
              {recoveryMode ? "Use an authenticator code instead" : "Use a recovery code instead"}
            </button>
          </>
        ) : (
          <>
            <div className="auth-field">
              <label htmlFor="auth-email">Email address</label>
              <input id="auth-email" className="input" type="email" autoComplete={mode === "login" ? "username" : "email"} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" required />
            </div>
            {mode === "register" && (
              <>
                <div className="auth-field">
                  <label htmlFor="auth-name">Name</label>
                  <input id="auth-name" className="input" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Ada Lovelace" required />
                </div>
                <div className="auth-field">
                  <label htmlFor="auth-handle">Handle</label>
                  <input id="auth-handle" className="input mono" autoComplete="nickname" value={handle} onChange={(e) => setHandle(e.target.value)} placeholder="ada" pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,38}" title="Use 1–39 letters, numbers, hyphens, or underscores." required />
                  <small>1–39 letters, numbers, hyphens, or underscores.</small>
                </div>
              </>
            )}
            <div className="auth-field">
              <label htmlFor="auth-password">Password</label>
              <div className="auth-password-field">
                <input id="auth-password" className="input" type={showPassword ? "text" : "password"} autoComplete={mode === "login" ? "current-password" : "new-password"} value={password} onChange={(e) => setPassword(e.target.value)} minLength={mode === "register" ? 8 : undefined} required />
                <button type="button" className="auth-password-toggle" aria-label={showPassword ? "Hide password" : "Show password"} onClick={() => setShowPassword((visible) => !visible)}>
                  {showPassword ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
                </button>
              </div>
              {mode === "register" && <small>Use at least 8 characters.</small>}
            </div>
            {error && <div className="auth-error" role="alert">{error}</div>}
            <button className="btn btn-primary auth-submit" disabled={busy || !email || !password}>
              {busy ? "Working…" : mode === "login" ? "Sign in" : "Create account"}{!busy && <ArrowRight size={15} aria-hidden="true" />}
            </button>
            <div className="auth-switch">
              <span>{mode === "login" ? "New to Forge?" : "Already have an account?"}</span>
              <button type="button" aria-label={mode === "login" ? "Need an account? Register" : "Have an account? Sign in"} onClick={() => { setMode(mode === "login" ? "register" : "login"); setError(null); }}>
                {mode === "login" ? "Create account" : "Sign in"}
              </button>
            </div>
          </>
        )}
      </form>
      <p className="auth-keyboard-hint">Press <span className="kbd">Ctrl+K / ⌘K</span> to navigate Forge.</p>
      </section>
    </div>
  );
}
