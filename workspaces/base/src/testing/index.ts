// No Vitest here: the shared store suite is in `@leyyo/webhook/testing/suite`, so a script or an
// application's test kit can take the memory store and the receiver without loading Vitest.
export { memoryWebhookStore } from './memory.ts';
export {
  memoryWebhookReceiver,
  type MemoryWebhookReceiver,
  type ReceivedWebhook,
} from './receiver.ts';
