import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { packageGuard, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import '@leyyo/webhook-document';

describe('one copy per process', () => {
  test('[webhook-t76] the package is registered once', () => {
    assert.equal(packageGuard.has('@leyyo/webhook-document'), true);
  });

  test('[webhook-t77] importing the package again throws a duplicate-package error with its name', async () => {
    vi.resetModules();
    for (const name of [
      '@leyyo/core',
      '@leyyo/document',
      '@leyyo/http',
      '@leyyo/protect',
      '@leyyo/webhook',
      '@leyyo/webhook-signature',
    ]) {
      packageGuard.$testReset(name);
    }
    const error = await testTool.rejectionOf(import('@leyyo/webhook-document'));
    assert.equal((error as DeveloperError).code, 'leyyo.core.package.duplicate');
    assert.equal((error as DeveloperError).params['packageName'], '@leyyo/webhook-document');
  });
});
