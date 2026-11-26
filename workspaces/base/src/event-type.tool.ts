import { WebhookTypeInvalidError } from './errors/webhook-type-invalid.error.ts';

/** A kebab-case segment. */
const SEGMENT = '[a-z0-9]+(?:-[a-z0-9]+)*';
/** `<domain>.<event-name>`, one segment or more after the domain. */
const TYPE = new RegExp(`^${SEGMENT}(?:\\.${SEGMENT})+$`);
/** `<domain>.*`. */
const DOMAIN = new RegExp(`^${SEGMENT}\\.\\*$`);
const MAX_LENGTH = 200;

/** The event types of messages and the filters of endpoints; not exported from the package. */
export interface EventTypeTool {
  /**
   * Checks an event type: `<domain>.<event-name>`, kebab-case segments, like the topics of a
   * broker (`invoices.invoice-paid`).
   * @throws {WebhookTypeInvalidError} When it is not.
   */
  check(type: string): void;
  /**
   * Checks the filters of an endpoint: at least one, each a type, `<domain>.*` or `*`; gives them
   * without repeats.
   * @throws {WebhookTypeInvalidError} When one is not valid, or there is none.
   */
  checkFilters(filters: readonly string[]): readonly string[];
  /** Whether a type is taken by one of the filters. */
  matches(filters: readonly string[], type: string): boolean;
}

class EventTypeToolImpl implements EventTypeTool {
  check(type: string): void {
    if (type.length > MAX_LENGTH || !TYPE.test(type)) {
      throw new WebhookTypeInvalidError({ type });
    }
  }

  checkFilters(filters: readonly string[]): readonly string[] {
    if (filters.length === 0) {
      throw new WebhookTypeInvalidError({ type: '' });
    }
    for (const filter of filters) {
      if (filter !== '*' && !DOMAIN.test(filter)) {
        this.check(filter);
      }
    }
    return [...new Set(filters)];
  }

  matches(filters: readonly string[], type: string): boolean {
    const domain = `${type.slice(0, type.indexOf('.'))}.*`;
    return filters.some((f) => f === '*' || f === type || f === domain);
  }
}

/** The event types of webhooks. */
export const eventTypeTool: EventTypeTool = new EventTypeToolImpl();
