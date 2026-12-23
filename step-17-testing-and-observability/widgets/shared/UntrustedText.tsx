/** Render database/import/event text as text, never as HTML. React escapes children. */
export function UntrustedText({ value }: { value: string }) {
  return <span>{value}</span>;
}
