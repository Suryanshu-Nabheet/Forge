export type BuildCompatibilityIssue =
  | { kind: "unsupported-lockfile"; lockfile: string }
  | { kind: "multiple-lockfiles"; lockfiles: string[] }
  | { kind: "private-or-git-dependency"; reason: string }
  | { kind: "dockerfile" }
  | { kind: "docker-unavailable" };

/** User-facing next steps for repository configurations the sandbox blocks. */
export function buildCompatibilityGuidance(issue: BuildCompatibilityIssue): string {
  switch (issue.kind) {
    case "unsupported-lockfile": {
      const manager = issue.lockfile.startsWith("yarn") ? "Yarn" : "Bun";
      return `${manager} lockfiles (${issue.lockfile}) are not supported by Forge PR build checks yet. `
        + "Switch to npm (package-lock.json or npm-shrinkwrap.json) or pnpm (pnpm-lock.yaml), remove the old lockfile, and push again.";
    }
    case "multiple-lockfiles":
      return `Multiple package-manager lockfiles were found (${issue.lockfiles.join(", ")}). `
        + "Keep one supported lockfile: package-lock.json or npm-shrinkwrap.json for npm, or pnpm-lock.yaml for pnpm.";
    case "private-or-git-dependency":
      return `${issue.reason}. Forge PR builds only fetch public packages from registry.npmjs.org. `
        + "For private registries or Git dependencies, run the build in your CI with its required credentials and network rules.";
    case "dockerfile":
      return "Forge PR build checks do not build repository Dockerfiles. Add an npm or pnpm build script, or run the Dockerfile build in your own CI.";
    case "docker-unavailable":
      return "Isolated build unavailable: Docker is required to run repository build code safely. Install or enable Docker for Forge, or run builds in your own CI.";
  }
}
