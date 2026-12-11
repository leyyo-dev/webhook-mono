import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHmac } from 'node:crypto';
import { config, Input, Output, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { HttpApi, Post, Status } from '@leyyo/common-http';
import { Controller, httpServer } from '@leyyo/server';
import { NodeHttpProvider } from '@leyyo/server-node';
import { memoryWebhookIdStore, VerifyWebhook, webhookReceivers } from '@leyyo/webhook-receiver';

const STRIPE_SECRET = 'whsec_stripe';
const SLACK_SECRET = 'slack-secret';
const ids = memoryWebhookIdStore();

/** What the handlers saw: the parsed bodies, by route. */
const seen: Record<'stripe' | 'slack', unknown[]> = { stripe: [], slack: [] };

@HttpApi('/hooks')
class TimedHooksApi {
  @Post('/stripe')
  @VerifyWebhook({ scheme: 'stripe', secrets: [STRIPE_SECRET] })
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  stripe(input: unknown): Promise<void> {
    seen.stripe.push(input);
    return Promise.resolve();
  }

  @Post('/slack')
  @VerifyWebhook({ scheme: 'slack', secrets: [SLACK_SECRET] })
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  slack(input: unknown): Promise<void> {
    seen.slack.push(input);
    return Promise.resolve();
  }
}

@Controller()
class TimedHooksController extends TimedHooksApi {}

let base = '';

/** Posts a body with headers to a route of `/hooks`. */
const post = (path: string, body: string, headers: Record<string, string>): Promise<Response> =>
  fetch(`${base}/hooks${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });

/** A `Stripe-Signature` of a body, signed at `timestampS`. */
const stripeSigned = (body: string, timestampS: number): Record<string, string> => ({
  'Stripe-Signature': `t=${String(timestampS)},v1=${createHmac('sha256', STRIPE_SECRET)
    .update(`${String(timestampS)}.${body}`)
    .digest('hex')}`,
});

/** An `X-Slack-Signature` of a body, signed at `timestampS`. */
const slackSigned = (body: string, timestampS: number): Record<string, string> => ({
  'X-Slack-Signature': `v0=${createHmac('sha256', SLACK_SECRET)
    .update(`v0:${String(timestampS)}:${body}`)
    .digest('hex')}`,
  'X-Slack-Request-Timestamp': String(timestampS),
});

beforeAll(async () => {
  config.load({ sources: [testTool.source({})] });
  webhookReceivers.attach('main', ids);
  const server = NodeHttpProvider.create().http({ port: 0, host: '127.0.0.1' }).attach();
  httpServer.mount({ controllers: [TimedHooksController] });
  const address = await server.listen();
  base = `http://127.0.0.1:${String(address.port)}`;
});

afterAll(async () => {
  await httpServer.close();
  httpServer.$testReset();
  provider.$testClear('http-server');
  config.$testReset();
  webhookReceivers.$testReset();
});

describe('schemes that sign a timestamp', () => {
  test('[webhook-t161] stripe and slack: a replay within toleranceMs runs once; a new try signed at another time runs again', async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const routes = [
      ['/stripe', seen.stripe, stripeSigned],
      ['/slack', seen.slack, slackSigned],
    ] as const;
    const body = '{"n":161}';
    for (const [path, handled, sign] of routes) {
      const headers = sign(body, nowS - 10);
      assert.equal((await post(path, body, headers)).status, 204, path);
      assert.equal((await post(path, body, headers)).status, 204, path);
      assert.equal(handled.length, 1, path);
      assert.equal((await post(path, body, sign(body, nowS - 5))).status, 204, path);
      assert.equal(handled.length, 2, path);
    }
  });
});
