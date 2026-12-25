import { SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaidWebhookVerifier } from '../src/providers/plaid/webhook.js';
import { bodyHash, fakeKeyClient, webhookKey } from './plaidWebhookFixtures.js';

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

describe('the signature on a Plaid webhook', () => {
  const secondsAgo = (seconds: number) => Math.floor(Date.now() / 1000) - seconds;

  it('is refused when the body is not the one that was signed', async () => {
    const { key, verifier } = await setup();
    const jwt = await key.sign(body);

    expect(await verifier.verify(body.replace('ERROR', 'LOGIN_REPAIRED'), jwt)).toBe(false);
    expect(await verifier.verify(`${body} `, jwt)).toBe(false);
    expect(await verifier.verify(body, jwt)).toBe(true);
  });

  it("is refused when another key made it under the real key's ID", async () => {
    const { verifier } = await setup();
    const forger = await webhookKey('key-1');

    expect(await verifier.verify(body, await forger.sign(body))).toBe(false);
  });

  it('is refused for any algorithm but ES256, without asking Plaid for the key', async () => {
    const { key, verifier, fetchKey } = await setup();
    // The public key is no secret, so anyone could sign with it as an HMAC secret.
    const hmac = await new SignJWT({ request_body_sha256: bodyHash(body) })
      .setProtectedHeader({ alg: 'HS256', kid: key.kid, typ: 'JWT' })
      .setIssuedAt()
      .sign(new TextEncoder().encode(JSON.stringify(key.jwk)));

    expect(await verifier.verify(body, hmac)).toBe(false);
    expect(fetchKey).not.toHaveBeenCalled();
  });

  it('is accepted for five minutes and refused after that', async () => {
    const { key, verifier } = await setup();

    expect(await verifier.verify(body, await key.sign(body, secondsAgo(4 * 60 + 59)))).toBe(true);
    expect(await verifier.verify(body, await key.sign(body, secondsAgo(5 * 60 + 1)))).toBe(false);
  });

  it('is required', async () => {
    const { verifier } = await setup();

    expect(await verifier.verify(body, undefined)).toBe(false);
  });
});
