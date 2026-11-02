/**
 * Secret redaction applied before writing to a remote store (design.md §5.7, Q22). The local
 * store keeps the original text, so the default implementation is a pass-through.
 */
export interface Redactor {
  redact(text: string): string;
}

export class NoopRedactor implements Redactor {
  redact(text: string): string {
    return text;
  }
}

export const noopRedactor: Redactor = new NoopRedactor();
