import { memoryWebhookStore } from '@leyyo/webhook/testing';
import { webhookStoreSuite } from '@leyyo/webhook/testing/suite';

webhookStoreSuite('memory', () => Promise.resolve(memoryWebhookStore()));
