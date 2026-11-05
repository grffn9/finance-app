import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { Env } from '../../config/env.js';
import type { AppServices } from '../../container.js';
import { verifyTellerWebhook } from '../../providers/teller/signatures.js';

interface PlaidWebhook {
  webhook_type?: string;
  webhook_code?: string;
  item_id?: string;
  error?: { error_code?: string } | null;
}

interface TellerWebhook {
  id?: string;
  type?: string;
  payload?: { enrollment_id?: string; reason?: string };
}

/**
 * Webhooks are hints, not data. Every handler either flips a status flag or triggers the
 * same idempotent sync the scheduler runs — so duplicates, reordering and missed
 * deliveries are all harmless. We ack fast (providers retry on slow responses) and do the
 * work after replying.
 *
 * Production note: the fire-and-forget below loses work if the process dies mid-sync.
 * The scheduled sync covers that gap; a durable queue would close it.
 */
export function registerWebhookRoutes(app: FastifyInstance, env: Env, s: AppServices) {
  app.post('/webhooks/plaid', async (req, reply) => {
    const verifier = s.providers.plaidWebhooks;
    const jwt = req.headers['plaid-verification'];
    if (!verifier || !(await verifier.verify(req.rawBody ?? '', typeof jwt === 'string' ? jwt : undefined))) {
      return reply.status(401).send({ error: 'Invalid signature' });
    }
    const body = req.body as PlaidWebhook;
    reply.status(200).send({ ok: true });
    background(req.log, () => handlePlaid(s, body));
  });

  app.post('/webhooks/teller', async (req, reply) => {
    const sig = req.headers['teller-signature'];
    if (!verifyTellerWebhook(req.rawBody ?? '', typeof sig === 'string' ? sig : undefined, env.TELLER_WEBHOOK_SECRETS)) {
      return reply.status(401).send({ error: 'Invalid signature' });
    }
    const body = req.body as TellerWebhook;
    reply.status(200).send({ ok: true });
    background(req.log, () => handleTeller(s, body));
  });
}

async function handlePlaid(s: AppServices, w: PlaidWebhook) {
  if (!w.item_id) return;
  const key = `${w.webhook_type}.${w.webhook_code}`;
  switch (key) {
    case 'TRANSACTIONS.SYNC_UPDATES_AVAILABLE':
    case 'LIABILITIES.DEFAULT_UPDATE':
    case 'ITEM.NEW_ACCOUNTS_AVAILABLE':
      await s.sync.syncByExternalId('plaid', w.item_id);
      return;
    case 'ITEM.ERROR':
      if (w.error?.error_code === 'ITEM_LOGIN_REQUIRED') {
        await s.sync.markStatus('plaid', w.item_id, 'reauth_required', 'ITEM_LOGIN_REQUIRED');
      }
      return;
    case 'ITEM.PENDING_EXPIRATION':
    case 'ITEM.PENDING_DISCONNECT':
      // Still working today, but will break soon; surface "reconnect" before it does.
      await s.sync.markStatus('plaid', w.item_id, 'reauth_required', w.webhook_code ?? null);
      return;
    case 'ITEM.USER_PERMISSION_REVOKED':
    case 'ITEM.USER_ACCOUNT_REVOKED':
      await s.sync.markStatus('plaid', w.item_id, 'disconnected', w.webhook_code ?? null);
      return;
    case 'ITEM.LOGIN_REPAIRED':
      await s.sync.markStatus('plaid', w.item_id, 'active', null);
      await s.sync.syncByExternalId('plaid', w.item_id);
      return;
    default:
      return; // Unhandled types are fine to drop; the scheduled sync is the source of truth.
  }
}

async function handleTeller(s: AppServices, w: TellerWebhook) {
  const enrollmentId = w.payload?.enrollment_id;
  switch (w.type) {
    case 'enrollment.disconnected':
      if (enrollmentId) await s.sync.markStatus('teller', enrollmentId, 'reauth_required', w.payload?.reason ?? 'disconnected');
      return;
    case 'transactions.processed':
      if (enrollmentId) await s.sync.syncByExternalId('teller', enrollmentId);
      return;
    default:
      return; // webhook.test, account.number_verification.processed
  }
}

function background(log: FastifyBaseLogger, fn: () => Promise<void>) {
  setImmediate(() => {
    fn().catch((err) => log.error({ err }, 'webhook handler failed'));
  });
}
