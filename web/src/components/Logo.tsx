// The Literacy mark: a heavy serif "L", drawn for Literacy (not taken from a typeface), on a rounded square.
// Same shape as web/public/favicon.svg. Colors follow the theme: square in the text color, letter in the background color.
export const LOGO_PATH =
  "M18.6 17H35.6V19.4C33.2 19.5 31.4 20.2 31.4 23.5V42.6H38.6C41.6 42.6 43.4 41.2 44.6 37.6L47.6 38.6L45.4 47Q32 46.6 18.6 47V44.5C21.9 44.4 23 43.6 23 40.5V23.5C23 20.4 21.8 19.6 18.6 19.4Z";

export function Logo({ size = 56, className }: { size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 64 64" role="img" aria-label="Literacy">
      <rect width="64" height="64" rx="14" fill="var(--lit-text)" />
      <path d={LOGO_PATH} fill="var(--lit-bg)" />
    </svg>
  );
}
