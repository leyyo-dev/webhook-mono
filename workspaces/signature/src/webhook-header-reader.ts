import { WebhookHeaderAbsentError } from './errors/webhook-header-absent.error.ts';

/**
 * The headers of a received call: a plain object as Node.js gives it (`req.headers`), names in any
 * case, values a string or a list. A header given twice counts by its first value.
 */
type HeaderSource = object;

/** Reads the headers of a received webhook; not exported from the package. */
export interface WebhookHeaderReader {
  /** A header by its name in any case, trimmed; `undefined` when it is missing or empty. */
  find(headers: HeaderSource, name: string): string | undefined;
  /**
   * A header by its name in any case, trimmed.
   * @throws {WebhookHeaderAbsentError} When it is missing or empty.
   */
  get(headers: HeaderSource, name: string): string;
}

class WebhookHeaderReaderImpl implements WebhookHeaderReader {
  find(headers: HeaderSource, name: string): string | undefined {
    const lower = name.toLowerCase();
    const raw: unknown = Object.entries(headers).find(([k]) => k.toLowerCase() === lower)?.[1];
    const first: unknown = Array.isArray(raw) ? (raw as unknown[])[0] : raw;
    const value = typeof first === 'string' ? first.trim() : undefined;
    return value === '' ? undefined : value;
  }

  get(headers: HeaderSource, name: string): string {
    const value = this.find(headers, name);
    if (value === undefined) {
      throw new WebhookHeaderAbsentError({ header: name });
    }
    return value;
  }
}

/** Reads the headers of a received webhook. */
export const webhookHeaderReader: WebhookHeaderReader = new WebhookHeaderReaderImpl();
