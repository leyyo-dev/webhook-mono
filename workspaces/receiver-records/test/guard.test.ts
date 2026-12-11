import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/webhook-receiver-records', () => import('@leyyo/webhook-receiver-records'));
