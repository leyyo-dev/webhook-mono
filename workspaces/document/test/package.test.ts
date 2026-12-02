import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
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

describe('docs', () => {
  test('[webhook-t143] the README tells the write order of a message as it is, not the old order as a protection', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const design = readFileSync(new URL('../../../docs/design.md', import.meta.url), 'utf8');
    assert.ok(readme.includes('A message is written before its deliveries, marked `isWriting`'));
    assert.ok(!readme.includes('A message is written after its deliveries'));
    assert.ok(!readme.includes('instead of being sent twice'));
    assert.ok(design.includes('marked `isWriting`, then its deliveries'));
  });
});
