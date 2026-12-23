import { afterAll, beforeAll, describe, test } from 'vitest';
import {
  config,
  defineCheck,
  ForbiddenError,
  Input,
  Output,
  pipeline,
  provider,
  registry,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { Post, Status } from '@leyyo/common-http';
import { Controller, httpServer, MemoryHttpProvider, type HttpReply } from '@leyyo/server';
import { webhookSignature } from '@leyyo/webhook-signature';
import { memoryWebhookIdStore, VerifyWebhook, webhookReceivers } from '@leyyo/webhook-receiver';

const SECRET = webhookSignature.createSecret();

/**
 * A rule that asks for a caller and finds none, as `@Authenticate` of `@leyyo/security` on a call
 * without a credential: tagged `security` only. 403, so it is told apart from the 401 of a
 * signature.
 */
const signedInDef = defineCheck({
  fqn: 'webhook-test.opener.SignedIn',
  contexts: ['http'],
  tags: ['security'],
  failure: ForbiddenError,
  defaultCallback: () => false,
});
const SignedIn = signedInDef.factory(() => signedInDef.decorate(undefined));

/** A decorator tagged `opens-security`, as `@Public` of `@leyyo/security` is. */
const openDef = registry.define({
  fqn: 'webhook-test.opener.Open',
  targets: ['class', 'method'],
  tags: ['security', 'opens-security'],
});
const Open = openDef.factory(() => openDef.decorate());

/** What the handlers took, by route. */
const seen: string[] = [];

/** The rule on the controller: every route of it takes signed calls only. */
@Controller({ path: '/provider-hooks' })
@VerifyWebhook({ secrets: () => [SECRET], ids: false })
@SignedIn()
class ProviderHooksController {
  @Post('/opened')
  @Open()
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  opened(): void {
    seen.push('opened');
  }

  @Post('/closed')
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  closed(): void {
    seen.push('closed');
  }
}

/** The rule on the route, the opener beside it. */
@Controller({ path: '/route-hooks' })
class RouteHooksController {
  @Post('/opened')
  @Open()
  @VerifyWebhook({ secrets: () => [SECRET], ids: false })
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  opened(): void {
    seen.push('route-opened');
  }

  @Post('/closed')
  @VerifyWebhook({ secrets: () => [SECRET], ids: false })
  @Input('unknown')
  @Output('undefined')
  @Status(204)
  closed(): void {
    seen.push('route-closed');
  }
}

let memory: MemoryHttpProvider;
const BODY = '{"n":1}';

/** Posts the body to a route, signed with `secret` or without a signature. */
const post = (path: string, secret?: string): Promise<HttpReply> =>
  memory.inject({
    method: 'POST',
    path,
    headers: {
      'content-type': 'application/json',
      ...(secret === undefined
        ? {}
        : webhookSignature.sign({ id: `msg_${path}`, body: BODY, secrets: [secret] })),
    },
    rawBody: Buffer.from(BODY),
  });

beforeAll(() => {
  config.load({ sources: [testTool.source({})] });
  webhookReceivers.attach('main', memoryWebhookIdStore());
  // Every route of the application asks for a caller.
  pipeline.use(signedInDef);
  memory = MemoryHttpProvider.create().attach();
  httpServer.mount({ controllers: [ProviderHooksController, RouteHooksController] });
});

afterAll(async () => {
  await testResets.$testRun();
  httpServer.$testReset();
  provider.$testClear('http-server');
  config.$testReset();
  webhookReceivers.$testReset();
});

describe('@VerifyWebhook under an opener (@Public of @leyyo/security)', () => {
  test("[webhook-t181] @VerifyWebhook on the controller stays under a method's @Public(): a call without a signature or with a forged one is 401 and never reaches the handler, a signed one passes without a user; a route without @Public() is asked for a user", async () => {
    testMatch.like(await post('/provider-hooks/opened'), {
      status: 401,
      body: { name: 'leyyo.webhook.signature.WebhookHeaderAbsentError' },
    });
    testMatch.like(await post('/provider-hooks/opened', webhookSignature.createSecret()), {
      status: 401,
      body: { name: 'leyyo.webhook.signature.WebhookSignatureInvalidError' },
    });
    testMatch.same(seen, []);
    // The caller rules of the application and of the class are gone, the signature check is not.
    testMatch.like(await post('/provider-hooks/opened', SECRET), { status: 204 });
    testMatch.same(seen, ['opened']);
    // The control: without `@Public()` a rightly signed call is asked for a user.
    testMatch.like(await post('/provider-hooks/closed', SECRET), {
      status: 403,
      body: { name: 'leyyo.core.ForbiddenError' },
    });
    testMatch.same(seen, ['opened']);
  });

  test('[webhook-t182] @Public() beside @VerifyWebhook on the route drops the caller rule of the application and never the signature check; without it the route asks for a user too', async () => {
    seen.length = 0;
    testMatch.like(await post('/route-hooks/opened'), {
      status: 401,
      body: { name: 'leyyo.webhook.signature.WebhookHeaderAbsentError' },
    });
    testMatch.like(await post('/route-hooks/opened', SECRET), { status: 204 });
    testMatch.like(await post('/route-hooks/closed', SECRET), {
      status: 403,
      body: { name: 'leyyo.core.ForbiddenError' },
    });
    testMatch.same(seen, ['route-opened']);
  });
});
