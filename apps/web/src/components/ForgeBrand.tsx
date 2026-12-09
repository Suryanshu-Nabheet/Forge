import Link from "next/link";

export function ForgeMark({ size = 26 }: { size?: number }) {
  return (
    <svg className="forge-mark" aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none">
      <rect x="1" y="1" width="22" height="22" rx="6" fill="var(--accent)" />
      <path d="M7 17V7M7 12h10V7" stroke="var(--accent-on)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="7" cy="17" r="1.5" fill="var(--accent-on)" />
      <circle cx="7" cy="7" r="1.5" fill="var(--accent-on)" />
      <circle cx="17" cy="7" r="1.5" fill="var(--accent-on)" />
    </svg>
  );
}

export function ForgeBrand({ href = "/", compact = false }: { href?: string; compact?: boolean }) {
  return (
    <Link href={href} prefetch={false} aria-label="Forge home" className="forge-brand">
      <ForgeMark />
      {!compact && <span>Forge</span>}
    </Link>
  );
}
