import Link from "next/link";

export function ForgeMark({ size = 30 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 32 32" fill="none">
      <rect width="32" height="32" rx="9" fill="var(--accent)" />
      <path d="M9 23V9h14M9 15h10M18 15v8" stroke="var(--bg)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
      <path d="m21.5 19.5 1.25 1.25L25 18.5" stroke="var(--bg)" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function ForgeBrand({ href = "/", compact = false }: { href?: string; compact?: boolean }) {
  return (
    <Link href={href} aria-label="Forge home" className="forge-brand">
      <ForgeMark />
      {!compact && <span>forge</span>}
    </Link>
  );
}
