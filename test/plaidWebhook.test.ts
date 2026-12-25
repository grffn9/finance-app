import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaidWebhookVerifier } from '../src/providers/plaid/webhook.js';
import { fakeKeyClient, webhookKey } from './plaidWebhookFixtures.js';

const MINUTE = 60_000;
const body = '{"webhook_type":"ITEM","webhook_code":"ERROR"}';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-06-15T12:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

async function setup() {
  const key = await webhookKey('key-1');
  const { client, fetchKey } = fakeKeyClient(key);
  const verifier = new PlaidWebhookVerifier(client);
  /** A webhook Plaid signs and sends now. */
  const deliver = async () => verifier.verify(body, await key.sign(body));
  return { key, fetchKey, verifier, deliver };
}

describe('the cached Plaid webhook verification key', () => {
  it('is fetched once for the webhooks that arrive within the hour', async () => {
    const { deliver, fetchKey } = await setup();

    expect(await deliver()).toBe(true);
    later(30 * MINUTE);
    expect(await deliver()).toBe(true);
    later(29 * MINUTE);
    expect(await deliver()).toBe(true);

    expect(fetchKey).toHaveBeenCalledTimes(1);
  });

  it('is fetched again after an hour, then kept for another hour', async () => {
    const { deliver, fetchKey } = await setup();
    await deliver();

    later(60 * MINUTE);
    expect(await deliver()).toBe(true);
    expect(fetchKey).toHaveBeenCalledTimes(2);

    later(59 * MINUTE);
    expect(await deliver()).toBe(true);
    expect(fetchKey).toHaveBeenCalledTimes(2);
  });

  it('is refused within an hour of Plaid retiring it', async () => {
    const { key, deliver } = await setup();
    expect(await deliver()).toBe(true);

    key.jwk.expired_at = Math.floor(Date.now() / 1000);
    later(60 * MINUTE);

    expect(await deliver()).toBe(false);
  });

  it('is refused when it was already retired, without asking Plaid on every webhook', async () => {
    const { key, deliver, fetchKey } = await setup();
    key.jwk.expired_at = Math.floor(Date.now() / 1000);

    expect(await deliver()).toBe(false);
    expect(await deliver()).toBe(false);

    expect(fetchKey).toHaveBeenCalledTimes(1);
  });

  it('is not trusted past the hour when Plaid cannot be asked, and works again once it can', async () => {
    const { deliver, fetchKey } = await setup();
    expect(await deliver()).toBe(true);
    later(60 * MINUTE);
    fetchKey.mockRejectedValueOnce(new Error('Plaid is down'));

    expect(await deliver()).toBe(false);
    expect(await deliver()).toBe(true);
  });
});
