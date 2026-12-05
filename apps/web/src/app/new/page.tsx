import Link from "next/link";
import { currentUser } from "@/server/session";
import NewRepoForm from "./NewRepoForm";

export default async function NewRepoPage() {
  const user = await currentUser();
  if (!user) {
    return (
      <div className="max-w-xl">
        <h1 className="text-lg font-semibold mb-2">New repository</h1>
        <div className="card p-5">
          <p className="text-[13px] text-[var(--text-dim)] mb-4">Sign in to create a repository.</p>
          <Link className="btn btn-primary" href="/login?next=%2Fnew">Sign in</Link>
        </div>
      </div>
    );
  }
  return <NewRepoForm />;
}
