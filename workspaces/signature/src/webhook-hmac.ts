import { createHmac, timingSafeEqual } from 'node:crypto';

/** The digest algorithms of the signatures of webhook senders. */
export type WebhookHmacAlgorithm = 'sha1' | 'sha256' | 'sha512';

/**
 * What every check of a signed webhook needs: an HMAC, a comparison in constant time and a check
 * of the timestamp. The schemes of single providers (Stripe, PayPal, Twilio, ...) build on it in
 * their own packages. Never compare a signature with `===`: its time tells an attacker how many
 * characters were right.
 * @see RFC 2104
 */
export interface WebhookHmac {
  /** The HMAC of `data` with `key`, as hex or base64 text. */
  hmac(
    algorithm: WebhookHmacAlgorithm,
    key: string | Uint8Array,
    data: string | Uint8Array,
    encoding: 'hex' | 'base64',
  ): string;
  /**
   * Whether two signatures are equal, compared in constant time; `false` for different lengths
   * (which an attacker learns anyway) and for `undefined`.
   */
  isEqual(expected: string, given: string | undefined): boolean;
  /**
   * Whether a timestamp (whole seconds since the epoch, a number or its digits) is within
   * `toleranceMs` of now, either way; `false` for anything else.
   */
  isFresh(timestampS: number | string | undefined, toleranceMs: number, nowMs?: number): boolean;
}

class WebhookHmacImpl implements WebhookHmac {
  hmac(
    algorithm: WebhookHmacAlgorithm,
    key: string | Uint8Array,
    data: string | Uint8Array,
    encoding: 'hex' | 'base64',
  ): string {
    return createHmac(algorithm, key).update(data).digest(encoding);
  }

  isEqual(expected: string, given: string | undefined): boolean {
    if (given === undefined) {
      return false;
    }
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(given, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  isFresh(
    timestampS: number | string | undefined,
    toleranceMs: number,
    nowMs = Date.now(),
  ): boolean {
    const seconds = this._secondsOf(timestampS);
    return seconds !== undefined && Math.abs(nowMs - seconds * 1000) <= toleranceMs;
  }

  /** Whole seconds of a number or of a string of digits; `undefined` for anything else. */
  private _secondsOf(timestampS: number | string | undefined): number | undefined {
    if (typeof timestampS === 'string') {
      return /^\d{1,15}$/.test(timestampS) ? Number(timestampS) : undefined;
    }
    return typeof timestampS === 'number' && Number.isSafeInteger(timestampS) && timestampS >= 0
      ? timestampS
      : undefined;
  }
}

/** The HMAC helpers of webhook checks. */
export const webhookHmac: WebhookHmac = new WebhookHmacImpl();
