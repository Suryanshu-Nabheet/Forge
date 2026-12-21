// Seed: demo org, users, repos, intents, PRs — deterministic + idempotent.
// Creates a PAT named "seed" (printed once) and a deliberately vulnerable
// branch that the autonomous reviewer will flag on push.

import { and, eq, isNull } from "drizzle-orm";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { db, users, organizations, orgMembers, repositories, intents, branches, personalAccessTokens } from "@forge/db";
import { hashPassword, createPat } from "@forge/db";
import { handlePostReceive } from "@forge/jobs";
import { initBareRepo, repoGitDir, listBranches, revParse } from "@forge/git";

const exec = promisify(execFile);
const ZERO_SHA = "0".repeat(40);
const DEMO_PASSWORD = process.env.FORGE_DEMO_PASSWORD ?? "password123";

async function upsertUser(email: string, name: string, handle: string) {
  const existing = (await db.select().from(users).where(eq(users.email, email)).limit(1))[0];
  if (existing) {
    if (process.env.FORGE_DEMO_PASSWORD !== undefined) {
      await db.update(users).set({ passwordHash: hashPassword(DEMO_PASSWORD) }).where(eq(users.id, existing.id));
    }
    return existing;
  }
  const [u] = await db.insert(users).values({ email, name, handle, passwordHash: hashPassword(DEMO_PASSWORD) })
    .returning({ id: users.id, email: users.email, name: users.name, handle: users.handle });
  return u!;
}

async function main() {
  if (process.env.NODE_ENV === "production") {
    throw new Error("The demo seed is disabled in production. Create production users through the registration flow.");
  }

  console.log("[seed] ensuring users…");
  const ada = await upsertUser("ada@acme.dev", "Ada Lovelace", "ada");
  const grace = await upsertUser("grace@acme.dev", "Grace Hopper", "grace");

  console.log("[seed] ensuring org + repo…");
  let org = (await db.select().from(organizations).where(eq(organizations.slug, "acme")).limit(1))[0];
  if (!org) {
    [org] = await db.insert(organizations).values({ slug: "acme", name: "ACME Corp", ownerId: ada.id })
      .returning();
  }
  // Org membership: ada (admin) + grace (write) — required by the authz layer.
  for (const [uid, role] of [[ada.id, "admin"] as const, [grace.id, "write"] as const]) {
    await db.insert(orgMembers).values({ orgId: org.id, userId: uid, role })
      .onConflictDoNothing();
  }
  let repo = (await db.select().from(repositories)
    .where(and(eq(repositories.orgId, org.id), eq(repositories.name, "iris"))).limit(1))[0];
  if (!repo) {
    [repo] = await db.insert(repositories).values({
      orgId: org.id, name: "iris", description: "Iris — authentication service", visibility: "public",
    }).returning();
  }

  // Idempotent intents
  for (const it of [
    { number: 3, title: "Add admin token revocation endpoint", description: "Admins need the ability to revoke sessions by user id. Must check admin privileges before revoking.", kind: "intent" as const, labels: ["security", "api"], authorId: grace.id },
    { number: 4, title: "Rate-limit login attempts", description: "5 attempts per minute per IP, then 429 with Retry-After.", kind: "issue" as const, labels: ["reliability"], authorId: ada.id },
  ]) {
    const existing = (await db.select({ id: intents.id }).from(intents)
      .where(and(eq(intents.repoId, repo.id), eq(intents.number, it.number))).limit(1))[0];
    if (!existing) {
      const { number, ...rest } = it;
      await db.insert(intents).values({ repoId: repo.id, number, ...rest });
    }
  }

  console.log("[seed] initializing bare repo + pushing commits…");
  await initBareRepo("acme", "iris");
  const gitDir = repoGitDir("acme", "iris");
  // The demo pushes happen before the web server is normally started. Skip
  // the HTTP hook and sync the resulting refs directly below.
  process.env.FORGE_SKIP_POST_RECEIVE = "1";

  const work = await mkdtemp(path.join(tmpdir(), "forge-seed-"));
  try {
    const hasMain = Boolean(await revParse(gitDir, "refs/heads/main"));
    const hasDraft = Boolean(await revParse(gitDir, "refs/heads/i3-admin-revocation"));

    // Rebuild either missing ref independently so an interrupted first seed
    // can be rerun safely.
    if (!hasMain || !hasDraft) {
      await exec("git", ["clone", "--quiet", gitDir, work]);
      const git = ["-C", work];
      if (!hasMain) {
        await mkdir(path.join(work, "src"), { recursive: true });
        await mkdir(path.join(work, "docs"), { recursive: true });

        await writeFile(path.join(work, "src", "auth.ts"),
`// Iris auth service — session issuance & verification.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export interface Session { userId: number; token: string; expiresAt: Date }

const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

export function issueSession(userId: number): Session {
  const token = randomBytes(32).toString("hex");
  return { userId, token, expiresAt: new Date(Date.now() + SESSION_TTL_MS) };
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function verifySession(stored: string, presented: string): boolean {
  const a = Buffer.from(stored, "hex");
  const b = Buffer.from(hashToken(presented), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

// Failure modes: expired sessions are rejected by callers checking expiresAt.
export function isExpired(s: Session): boolean {
  return s.expiresAt.getTime() <= Date.now();
}
`);
        await writeFile(path.join(work, "docs", "architecture.md"),
`# Iris architecture

## Auth

Sessions are issued by \`issueSession\` in \`src/auth.ts\`. Tokens are stored hashed (sha256).

## Failure

\`isExpired\` guards expiry; callers reject expired sessions with 401.
`);
        await writeFile(path.join(work, "package.json"), JSON.stringify({
          name: "iris", version: "0.1.0", private: true,
          scripts: { build: "echo iris build ok", test: "echo no tests yet" },
        }, null, 2));
        await writeFile(path.join(work, "README.md"), "# Iris\n\nAuth service for ACME.\n");

        await exec("git", [...git, "add", "."]);
        await exec("git", [...git, "-c", "user.name=Ada Lovelace", "-c", "user.email=ada@acme.dev", "commit", "--quiet", "-m", "feat: core session auth"]);
        await exec("git", [...git, "push", "--quiet", gitDir, "HEAD:refs/heads/main"]);
      } else {
        await exec("git", [...git, "checkout", "--quiet", "main"]);
      }

      // Vulnerable draft branch (secrets + eval) for the reviewer to catch on PR push.
      if (!hasDraft) {
        await writeFile(path.join(work, "src", "revoke.ts"),
`// Admin session revocation endpoint (draft).
const ADMIN_TOKEN = "ghp_9f8e7d6c5b4a321987654321abcdef";
export function revoke(userId: number, rawInput: string) {
  eval("revoked.add(" + rawInput + ")");
  return userId;
}
`);
        await exec("git", [...git, "add", "."]);
        await exec("git", [...git, "-c", "user.name=Grace Hopper", "-c", "user.email=grace@acme.dev", "commit", "--quiet", "-m", "wip: revocation endpoint"]);
        await exec("git", [...git, "push", "--quiet", gitDir, "HEAD:refs/heads/i3-admin-revocation"]);
      }
      await exec("git", [...git, "checkout", "--quiet", "main"]);
    }
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }

  // Git refs can exist even when their post-receive request was missed (as on
  // first start, when no server is listening). Import and enqueue only refs
  // whose current SHA is missing or stale in the database.
  const knownBranches = await db.select({ name: branches.name, commitSha: branches.commitSha })
    .from(branches).where(eq(branches.repoId, repo.id));
  const knownByName = new Map(knownBranches.map((branch) => [branch.name, branch.commitSha]));
  for (const branchName of await listBranches(gitDir)) {
    const sha = await revParse(gitDir, `refs/heads/${branchName}`);
    if (!sha || knownByName.get(branchName) === sha) continue;
    await handlePostReceive({
      org: "acme",
      repo: "iris",
      updates: [{ old: knownByName.get(branchName) ?? ZERO_SHA, new: sha, ref: `refs/heads/${branchName}` }],
    });
  }

  // Rotate the demo PAT only after seeding and sync succeed; retain revoked
  // rows so the credential history remains auditable.
  await db.update(personalAccessTokens).set({ revokedAt: new Date() }).where(and(
    eq(personalAccessTokens.userId, ada.id),
    eq(personalAccessTokens.name, "seed"),
    isNull(personalAccessTokens.revokedAt),
  ));
  const { token } = await createPat(ada.id, "seed", ["repo:read", "repo:write"]);

  const baseUrl = (process.env.FORGE_EXTERNAL_URL ?? `http://localhost:${process.env.FORGE_PORT ?? 3000}`).replace(/\/+$/, "");
  const cloneUrl = new URL("/git/acme/iris.git", `${baseUrl}/`);
  cloneUrl.username = "ada";
  cloneUrl.password = token;

  console.log("[seed] done.");
  console.log(`  users:    ada@acme.dev / ${process.env.FORGE_DEMO_PASSWORD ? "FORGE_DEMO_PASSWORD" : "password123"}, grace@acme.dev / ${process.env.FORGE_DEMO_PASSWORD ? "FORGE_DEMO_PASSWORD" : "password123"}`);
  console.log(`  repo:     ${baseUrl}/acme/iris`);
  console.log(`  PAT:      ${token}`);
  console.log(`  git:      git clone ${cloneUrl.toString()}`);
}

main().then(() => process.exit(0)).catch((err) => {
  console.error("[seed] failed:", err);
  process.exit(1);
});
