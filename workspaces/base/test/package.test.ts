import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { packageGuard, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import '@leyyo/webhook';

describe('one copy per process', () => {
  test('[webhook-t60] the package is registered once', () => {
    assert.equal(packageGuard.has('@leyyo/webhook'), true);
  });

  test('[webhook-t61] importing the package again throws a duplicate-package error with its name', async () => {
    vi.resetModules();
    packageGuard.$testReset('@leyyo/core');
    packageGuard.$testReset('@leyyo/http');
    packageGuard.$testReset('@leyyo/protect');
    packageGuard.$testReset('@leyyo/webhook-signature');
    const error = await testTool.rejectionOf(import('@leyyo/webhook'));
    assert.equal((error as DeveloperError).code, 'leyyo.core.package.duplicate');
    assert.equal((error as DeveloperError).params['packageName'], '@leyyo/webhook');
  });
});
