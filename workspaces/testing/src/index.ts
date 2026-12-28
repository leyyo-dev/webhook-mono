// The shared tests of the webhook packages. They need Vitest, so they live in this test-only
// package (a dev dependency); the fakes that need no Vitest stay in `@leyyo/webhook/testing`.
import './leyyo/guard.ts';

export { webhookStoreSuite } from './suite.ts';
