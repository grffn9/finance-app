import type { Env } from './config/env.js';
import { createDb, type Db } from './db.js';
import { TokenCipher } from './lib/crypto.js';
import { createProviders, type Providers } from './providers/registry.js';
import { AuthService } from './services/authService.js';
import { ConnectionService } from './services/connectionService.js';
import { DebtService } from './services/debtService.js';
import { ProfileService } from './services/profileService.js';
import { RecordsService } from './services/recordsService.js';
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
  simulation: SimulationService;
  auth: AuthService;
}

/** Composition root: the only place that knows how the pieces are wired together. */
export interface ServiceOverrides extends Partial<Pick<AppServices, 'db' | 'providers'>> {
  /** Replaces the simulation engine (tests use one that fails). */
  simulationEngine?: SimulationEngine;
}

export function createServices(env: Env, log: Logger, overrides: ServiceOverrides = {}): AppServices {
  const db = overrides.db ?? createDb();
  const providers = overrides.providers ?? createProviders(env);
  const cipher = new TokenCipher(env.TOKEN_ENCRYPTION_KEY);
  const sync = new SyncService(db, providers, cipher, log);
  const debts = new DebtService(db);
  const profile = new ProfileService(db);
  return {
    db,
    providers,
    sync,
    connections: new ConnectionService(db, providers, cipher, sync),
    debts,
    records: new RecordsService(db),
    profile,
    spending: new SpendingService(db, debts),
    auth: new AuthService(db),
    simulation: new SimulationService(db, debts, log, overrides.simulationEngine, profile),
  };
}

export const consoleLogger: Logger = {
  info: (o, m) => console.log(m ?? '', JSON.stringify(o)),
  warn: (o, m) => console.warn(m ?? '', JSON.stringify(o)),
  error: (o, m) => console.error(m ?? '', JSON.stringify(o)),
};
