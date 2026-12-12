const LABELS: Record<string, string> = {
  phone: 'Phone',
  microphone: 'Mic',
  system: 'System',
  extension: 'Extension',
  cloud: 'Cloud',
  file: 'File',
};

/** Human label for a caption origin; unknown origins pass through unchanged. */
export function originLabel(origin: string | undefined): string {
  if (!origin) return '';
  return LABELS[origin] ?? origin;
}

/**
 * Small origin chip shared by the caption window, the live list and history rows.
 * Renders nothing when the origin is unknown/absent.
 */
export function SourceChip({ origin, className = 'badge' }: { origin?: string; className?: string }) {
  const label = originLabel(origin);
  if (label === '') return null;
  return <span className={`${className} source-chip`}>{label}</span>;
}
