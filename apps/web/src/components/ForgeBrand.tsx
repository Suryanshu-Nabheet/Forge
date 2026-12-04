import Link from "next/link";

export function ForgeMark({ size = 30 }: { size?: number }) {
  return (
    <svg className="forge-mark" aria-hidden="true" width={size} height={size} viewBox="0 0 32 32" fill="none">
      <rect width="32" height="32" rx="9" fill="var(--brand-mark-bg)" />
      <path d="M11 4.5 12.15 7l2.7 1.05-2.7 1.1L11 11.7 9.85 9.15l-2.7-1.1L9.85 7 11 4.5Z" fill="var(--brand-mark-spark)" />
      <path d="M6 13.1h8.45c1.3 0 2.55-.5 3.47-1.42l1.64-1.62c.37-.37.88-.58 1.4-.58h3.45c.88 0 1.59.71 1.59 1.59v2.06c0 .46-.2.9-.55 1.2l-2.34 1.97 2.82 2.08c.5.36.6 1.06.24 1.56l-1.67 2.31c-.36.5-.94.8-1.55.8h-3.58l-1.16 3.25h-9.5l1.46-3.25H7.5c-.83 0-1.5-.67-1.5-1.5v-6.95c0-.83.67-1.5 1.5-1.5Z" fill="var(--brand-mark-fg)" />
    </svg>
  );
}

export function ForgeBrand({ href = "/", compact = false }: { href?: string; compact?: boolean }) {
  return (
    <Link href={href} aria-label="Forge home" className="forge-brand">
      <ForgeMark />
      {!compact && <span>Forge</span>}
    </Link>
  );
}
