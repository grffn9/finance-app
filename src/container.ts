import { accessSettings, type Env } from './config/env.js';
import { createDb, type Db } from './db.js';
import { TokenCipher } from './lib/crypto.js';
import { createProviders, type Providers } from './providers/registry.js';
import { AuthService } from './services/authService.js';
import { CategorizationService } from './services/categorizationService.js';
import { ConnectionService } from './services/connectionService.js';
import { DebtPaymentService } from './services/debtPaymentService.js';
import { DebtService } from './services/debtService.js';
import { HouseholdPlanService } from './services/householdPlanService.js';
import { PayoffService } from './services/payoffService.js';
import { ProfileService } from './services/profileService.js';
import { RecordsService } from './services/recordsService.js';
import { RecurringService } from './services/recurringService.js';
import { type SimulationEngine, SimulationService } from './services/simulationService.js';
import { SpendingService } from './services/spendingService.js';
import { SyncService, type Logger } from './services/syncService.js';

export interface AppServices {
  db: Db;
  providers: Providers;
  sync: SyncService;
  connections: ConnectionService;
  debts: DebtService;
  records: RecordsService;
  profile: ProfileService;
  spending: SpendingService;
  categorization: CategorizationService;
  debtPayments: DebtPaymentService;
  recurring: RecurringService;
  payoff: PayoffService;
  householdPlan: HouseholdPlanService;
  simulation: SimulationService;
  auth: AuthService;
}

/** Composition root: the only place that knows how the pieces are wired together. */
export interface ServiceOverrides extends Partial<Pick<AppServices, 'db' | 'providers'>> {
  /** Replaces the simulation engine (tests use one that fails). */
  simulationEngine?: SimulationEngine;
}

export function createServices(env: Env, log: Logger, overrides: ServiceOverrides = {}): AppServices {
  const db = overrides.db ?? createDb(env.DATABASE_URL);
  const providers = overrides.providers ?? createProviders(env);
  const cipher = new TokenCipher(env.TOKEN_ENCRYPTION_KEY);
  const sync = new SyncService(db, providers, cipher, log, env.SIGN_IN_WITH_ACCESS ? (accessSettings(env)?.allowedEmails ?? null) : null);
  const debts = new DebtService(db);
  const profile = new ProfileService(db);
  const spending = new SpendingService(db, debts);
  const records = new RecordsService(db);
  return {
    db,
    providers,
    sync,
    connections: new ConnectionService(db, providers, cipher, sync),
    debts,
    records,
    profile,
    spending,
    categorization: new CategorizationService(db, records),
    debtPayments: new DebtPaymentService(db, records),
    recurring: new RecurringService(db),
    payoff: new PayoffService(db, debts, spending),
    householdPlan: new HouseholdPlanService(db, debts),
    auth: new AuthService(db),
    simulation: new SimulationService(db, debts, log, overrides.simulationEngine, profile),
  };
}

export const consoleLogger: Logger = {
  info: (o, m) => console.log(m ?? '', JSON.stringify(o)),
  warn: (o, m) => console.warn(m ?? '', JSON.stringify(o)),
  error: (o, m) => console.error(m ?? '', JSON.stringify(o)),
};
