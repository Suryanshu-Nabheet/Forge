import { currentUser } from "@/server/session";
import AccountSettingsPanel from "./AccountSettingsPanel";

export default async function SettingsPage() {
  const user = await currentUser();
  if (!user) {
    return (
      <div className="max-w-xl">
        <h1 className="text-lg font-semibold mb-2">Account settings</h1>
        <div className="card p-5">
          <p className="text-[13px] text-[var(--text-dim)] mb-4">
            Sign in to manage SSH keys, personal access tokens, and two-factor authentication.
          </p>
          <a className="btn btn-primary" href="/login?next=%2Fsettings">Sign in</a>
        </div>
      </div>
    );
  }
  return <AccountSettingsPanel />;
}
