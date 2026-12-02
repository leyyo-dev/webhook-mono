import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/webhook-records', () => import('@leyyo/webhook-records'));
