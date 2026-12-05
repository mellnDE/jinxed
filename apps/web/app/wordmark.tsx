/** jinxed wordmark: lowercase sans with a stylised X accent (spec §16.1). */
export function Wordmark() {
  return (
    <span className="inline-flex items-center gap-1.5 text-lg font-semibold tracking-tight text-text">
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" focusable="false">
        <path d="M3 3 L15 15" stroke="var(--jx-primary)" strokeWidth="2.5" strokeLinecap="round" />
        <path d="M15 3 L3 15" stroke="var(--jx-accent)" strokeWidth="2.5" strokeLinecap="round" />
      </svg>
      <span>
        jin<span className="text-primary">x</span>ed
      </span>
    </span>
  );
}
