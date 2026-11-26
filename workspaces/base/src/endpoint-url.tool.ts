import { isIP } from 'node:net';
import { settings } from '@leyyo/core';
import { addressGuard } from '@leyyo/http';
import { WebhookUrlInvalidError } from './errors/webhook-url-invalid.error.ts';
import { WebhookSettings } from './webhook.settings.ts';

const MAX_LENGTH = 2048;
/** Ports below 1024 that a receiver may use; every port from 1024 on is allowed. */
const LOW_PORTS = new Set(['', '80', '443']);

/** The URL rules of endpoints; not exported from the package. */
export interface EndpointUrlTool {
  /**
   * Checks the URL of an endpoint: `https` (`http` only with `allowHttp`), no user or password,
   * port 80, 443 or 1024 and above, a host that is a name or a public IP and not `localhost`;
   * `allowHosts` of `WebhookSettings` lets a host through. Gives the URL as `URL` writes it.
   * @throws {WebhookUrlInvalidError} With the origin and the reason.
   */
  check(url: string): string;
}

class EndpointUrlToolImpl implements EndpointUrlTool {
  check(url: string): string {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch (e) {
      throw WebhookUrlInvalidError.from(e, { origin: '', reason: 'not-a-url' });
    }
    const options = settings.get(WebhookSettings);
    const refuse = (reason: string): WebhookUrlInvalidError =>
      new WebhookUrlInvalidError({ origin: parsed.origin, reason });
    if (url.length > MAX_LENGTH) {
      throw refuse('too-long');
    }
    const isHttp = parsed.protocol === 'http:';
    if (parsed.protocol !== 'https:' && !(isHttp && options.allowHttp)) {
      throw refuse('not-https');
    }
    if (parsed.username !== '' || parsed.password !== '') {
      throw refuse('credentials');
    }
    if (!LOW_PORTS.has(parsed.port) && Number(parsed.port) < 1024) {
      throw refuse('port');
    }
    const host = parsed.hostname.toLowerCase();
    // An IPv6 literal keeps its brackets in a URL; `::1` and `[::1]` name the same host.
    const bare = (name: string): string => name.toLowerCase().replace(/^\[(.*)\]$/, '$1');
    const isAllowed = options.allowHosts.some((h) => bare(h) === bare(host));
    if (!isAllowed && !this._isPublicHost(host)) {
      throw refuse('host');
    }
    return parsed.toString();
  }

  /** Whether a host may be called: a public IP, or a name that is not `localhost` or local. */
  private _isPublicHost(host: string): boolean {
    const address = host.startsWith('[') ? host.slice(1, -1) : host;
    if (isIP(address) !== 0) {
      return addressGuard.isPublic(address);
    }
    return (
      host !== 'localhost' &&
      !host.endsWith('.localhost') &&
      !host.endsWith('.local') &&
      !host.endsWith('.internal') &&
      host.includes('.')
    );
  }
}

/** The URL rules of endpoints. */
export const endpointUrlTool: EndpointUrlTool = new EndpointUrlToolImpl();
