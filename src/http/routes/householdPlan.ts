import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppServices } from '../../container.js';
import {
  bonusCreateSchema,
  bonusUpdateSchema,
  fundCreateSchema,
  fundEntrySchema,
  fundUpdateSchema,
  incomeCreateSchema,
  incomeUpdateSchema,
  paydayCheckSchema,
  planUpdateSchema,
  whatIfSchema,
} from '../../services/householdPlanService.js';
import { actingUserId } from './api.js';

const id = z.string().min(1).max(64);
const userBody = z.object({ userId: id.optional() });

/** The household plan (docs/household-plan.md). Everyone but its active members gets 403, except from reading and joining. */
export function registerHouseholdPlanRoutes(app: FastifyInstance, s: AppServices) {
  const plan = s.householdPlan;
  const base = '/api/household-plan';
  const paramId = (req: FastifyRequest) => z.object({ id }).parse(req.params).id;
  /** The acting member, from the query (GET and DELETE) or the body. */
  const byQuery = (req: FastifyRequest) => actingUserId(req, userBody.parse(req.query).userId);
  const byBody = (req: FastifyRequest) => actingUserId(req, userBody.parse(req.body ?? {}).userId);
  /** The body checked by `schema`, which drops `userId`. */
  const bodyOf = <S extends z.ZodTypeAny>(req: FastifyRequest, schema: S): z.output<S> => schema.parse(req.body ?? {});

  app.get(base, async (req) => plan.get(byQuery(req)));
  app.patch(base, async (req) => plan.update(byBody(req), bodyOf(req, planUpdateSchema)));

  app.post(`${base}/join`, async (req) => plan.join(byBody(req)));
  app.post(`${base}/members/:id/approve`, async (req) => plan.approve(byBody(req), paramId(req)));
  app.delete(`${base}/members/:id`, async (req, reply) => {
    await plan.removeMember(byQuery(req), paramId(req));
    return reply.status(204).send();
  });

  app.post(`${base}/incomes`, async (req, reply) => reply.status(201).send(await plan.addIncome(byBody(req), bodyOf(req, incomeCreateSchema))));
  app.patch(`${base}/incomes/:id`, async (req) => plan.updateIncome(byBody(req), paramId(req), bodyOf(req, incomeUpdateSchema)));
  app.delete(`${base}/incomes/:id`, async (req, reply) => {
    await plan.removeIncome(byQuery(req), paramId(req));
    return reply.status(204).send();
  });

  app.post(`${base}/funds`, async (req, reply) => reply.status(201).send(await plan.addFund(byBody(req), bodyOf(req, fundCreateSchema))));
  app.patch(`${base}/funds/:id`, async (req) => plan.updateFund(byBody(req), paramId(req), bodyOf(req, fundUpdateSchema)));
  app.post(`${base}/funds/:id/entries`, async (req, reply) =>
    reply.status(201).send(await plan.addFundEntry(byBody(req), paramId(req), bodyOf(req, fundEntrySchema))),
  );

  app.post(`${base}/bonuses`, async (req, reply) => reply.status(201).send(await plan.addBonus(byBody(req), bodyOf(req, bonusCreateSchema))));
  app.patch(`${base}/bonuses/:id`, async (req) => plan.updateBonus(byBody(req), paramId(req), bodyOf(req, bonusUpdateSchema)));
  app.delete(`${base}/bonuses/:id`, async (req, reply) => {
    await plan.removeBonus(byQuery(req), paramId(req));
    return reply.status(204).send();
  });

  app.put(`${base}/payday-checks`, async (req) => plan.setCheck(byBody(req), bodyOf(req, paydayCheckSchema)));
  app.post(`${base}/what-if`, async (req) => plan.whatIf(byBody(req), bodyOf(req, whatIfSchema)));
}
