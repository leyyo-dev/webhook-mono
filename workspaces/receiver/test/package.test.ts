import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { packageGuard, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import '@leyyo/webhook-receiver';

describe('one copy per process', () => {
  test('[webhook-t128] the package is registered once', () => {
    assert.equal(packageGuard.has('@leyyo/webhook-receiver'), true);
  });

  test('[webhook-t129] importing the package again throws a duplicate-package error with its name', async () => {
    vi.resetModules();
    for (const name of ['@leyyo/core', '@leyyo/server', '@leyyo/webhook-signature']) {
      packageGuard.$testReset(name);
    }
    const error = await testTool.rejectionOf(import('@leyyo/webhook-receiver'));
    assert.equal((error as DeveloperError).code, 'leyyo.core.package.duplicate');
    assert.equal((error as DeveloperError).params['packageName'], '@leyyo/webhook-receiver');
  });
});
