import { memoryWebhookStore } from '@leyyo/webhook/testing';
import { webhookStoreSuite } from '@leyyo/webhook-testing';

webhookStoreSuite('memory', () => Promise.resolve(memoryWebhookStore()));
