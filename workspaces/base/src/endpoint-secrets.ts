import { dataProtection } from '@leyyo/protect';
import { webhookSignature } from '@leyyo/webhook-signature';
import type { WebhookEndpointRecord } from './store.ts';

/** The purpose the secrets of endpoints are protected with. */
const PURPOSE = 'leyyo.webhook.endpoint-secret';

/** The signing secrets of endpoints, protected by `@leyyo/protect`; not exported from the package. */
export interface EndpointSecrets {
  /** A new secret (`whsec_` and 32 random bytes): as it is shown once, and as it is kept. */
  create(): { readonly plain: string; readonly stored: string };
  /** The secrets that sign a call now: the current one, and the previous one until its end. */
  signingOf(record: WebhookEndpointRecord, now: Date): readonly string[];
}

class EndpointSecretsImpl implements EndpointSecrets {
  create(): { readonly plain: string; readonly stored: string } {
    const plain = webhookSignature.createSecret();
    return { plain, stored: dataProtection.forPurpose(PURPOSE).protect(plain) };
  }

  signingOf(record: WebhookEndpointRecord, now: Date): readonly string[] {
    const protector = dataProtection.forPurpose(PURPOSE);
    const secrets = [protector.unprotect(record.secret)];
    if (
      record.previousSecret !== undefined &&
      record.previousUntil !== undefined &&
      Date.parse(record.previousUntil) > now.getTime()
    ) {
      secrets.push(protector.unprotect(record.previousSecret));
    }
    return secrets;
  }
}

/** The signing secrets of endpoints. */
export const endpointSecrets: EndpointSecrets = new EndpointSecretsImpl();
