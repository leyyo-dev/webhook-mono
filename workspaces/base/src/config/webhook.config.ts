import { Config, Field, Secret } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The ed25519 keys of asymmetric signatures (`WEBHOOK_SIGNING_KEYS`): `whsk_` secret keys of
 * `webhookSignature.createKeyPair()`, separated by `;`. Every call is signed with each of them
 * (`v2a`, with the endpoint's id), next to its own secret (`v1`); one pair per environment is
 * enough, as the spec says. Rotated by adding the new key, giving receivers its public key
 * (`webhooks.publicKeys()`), and removing the old one later. Without it no `v2a` signature is
 * sent. Built on its first read (`onDemand`).
 */
@Config(FQN, { prefix: 'WEBHOOK', onDemand: true })
export class WebhookConfig {
  /** The secret keys, `whsk_` and base64 of 32 bytes each. */
  @Field('List<leyyo.core.PlainText> | undefined')
  @Secret()
  signingKeys?: string[];
}
