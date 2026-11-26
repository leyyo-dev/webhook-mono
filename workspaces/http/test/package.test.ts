import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { packageGuard, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import '@leyyo/webhook-http';

describe('one copy per process', () => {
  test('[webhook-t90] the package is registered once', () => {
    assert.equal(packageGuard.has('@leyyo/webhook-http'), true);
  });

  test('[webhook-t91] importing the package again throws a duplicate-package error with its name', async () => {
    vi.resetModules();
    for (const name of [
      '@leyyo/core',
      '@leyyo/common-http',
      '@leyyo/server',
      '@leyyo/webhook-types',
      '@leyyo/http',
      '@leyyo/protect',
      '@leyyo/webhook',
      '@leyyo/webhook-signature',
    ]) {
      packageGuard.$testReset(name);
    }
    const error = await testTool.rejectionOf(import('@leyyo/webhook-http'));
    assert.equal((error as DeveloperError).code, 'leyyo.core.package.duplicate');
    assert.equal((error as DeveloperError).params['packageName'], '@leyyo/webhook-http');
  });
});
