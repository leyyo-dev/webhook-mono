import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/webhook-testing', () => import('@leyyo/webhook-testing'));
