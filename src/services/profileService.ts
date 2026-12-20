import { z } from 'zod';
import type { Db } from '../db.js';
import { inferAssetBucket, type ManualAssetBucket } from '../simulation/derive.js';
import { PAY_FREQUENCIES } from '../simulation/form.js';
import { effectiveStateTaxBps, findStateTaxRate, stateTaxRateBps } from '../simulation/taxTables.js';
import { HttpError } from './connectionService.js';

export { inferAssetBucket };
export type AssetBucket = ManualAssetBucket;

/** Matches the 32-bit Int ceiling used across Account and ManualDebtTerms. */
const MAX_STORED_CENTS = 2_147_483_647;

export const ASSET_KINDS = ['checking', 'savings', 'investment', 'retirement'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];

export const ASSET_SUBTYPES = ['savings', 'taxable', 'traditional', 'roth', 'hsa'] as const;
export type AssetSubtype = (typeof ASSET_SUBTYPES)[number];

export const profileUpdateSchema = z.object({
  minimumCashBufferCents: z.number().int().min(0).max(MAX_STORED_CENTS).optional(),
  incomeCents: z.number().int().min(0).max(MAX_STORED_CENTS).nullable().optional(),
  payFrequency: z.enum(PAY_FREQUENCIES).nullable().optional(),
  bonusCents: z.number().int().min(0).max(MAX_STORED_CENTS).nullable().optional(),
  bonusMonths: z
    .array(z.number().int().min(1).max(12))
    .max(12)
    .transform((arr) => [...new Set(arr)].sort((a, b) => a - b))
    .nullable()
    .optional(),
  taxState: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/, 'Use a two-letter state code')
    .refine((code) => findStateTaxRate(code) !== null, 'Unknown US state code')
    .nullable()
    .optional(),
  taxRateOverrideBps: z.number().int().min(0).max(10_000).nullable().optional(),
  setupStep: z.number().int().min(0).max(20).optional(),
  completeSetup: z.boolean().optional(),
});
export type ProfileUpdateInput = z.infer<typeof profileUpdateSchema>;

export const manualAssetCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  kind: z.enum(ASSET_KINDS),
  subtype: z.enum(ASSET_SUBTYPES).nullable().optional(),
  balanceCents: z.number().int().min(0).max(MAX_STORED_CENTS),
});
export type ManualAssetCreateInput = z.infer<typeof manualAssetCreateSchema>;

export const manualAssetUpdateSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  kind: z.enum(ASSET_KINDS).optional(),
  subtype: z.enum(ASSET_SUBTYPES).nullable().optional(),
  balanceCents: z.number().int().min(0).max(MAX_STORED_CENTS).optional(),
});
export type ManualAssetUpdateInput = z.infer<typeof manualAssetUpdateSchema>;

export interface FinancialProfileView {
  userId: string;
  minimumCashBufferCents: number;
  incomeCents: number | null;
  payFrequency: (typeof PAY_FREQUENCIES)[number] | null;
  bonusCents: number | null;
  bonusMonths: number[];
  taxState: string | null;
  taxRateOverrideBps: number | null;
  builtinStateTaxBps: number | null;
  effectiveStateTaxBps: number | null;
  setupStep: number;
  setupCompletedAt: string | null;
}

export interface ManualAssetAccountView {
  id: string;
  userId: string;
  name: string;
  kind: AssetKind;
  subtype: AssetSubtype | null;
  balanceCents: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProfileData {
  profile: FinancialProfileView;
  accounts: ManualAssetAccountView[];
}

function parseBonusMonths(json: string | null | undefined): number[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((m): m is number => Number.isInteger(m) && m >= 1 && m <= 12) : [];
  } catch {
    return [];
  }
}

function toProfileView(
  userId: string,
  row: {
    minimumCashBufferCents: number;
    incomeCents: number | null;
    payFrequency: string | null;
    bonusCents: number | null;
    bonusMonthsJson: string | null;
    taxState: string | null;
    taxRateOverrideBps: number | null;
    setupStep: number;
    setupCompletedAt: Date | null;
  } | null,
): FinancialProfileView {
  const taxState = row?.taxState ?? null;
  const taxRateOverrideBps = row?.taxRateOverrideBps ?? null;
  return {
    userId,
    minimumCashBufferCents: row?.minimumCashBufferCents ?? 0,
    incomeCents: row?.incomeCents ?? null,
    payFrequency: (row?.payFrequency as FinancialProfileView['payFrequency']) ?? null,
    bonusCents: row?.bonusCents ?? null,
    bonusMonths: parseBonusMonths(row?.bonusMonthsJson),
    taxState,
    taxRateOverrideBps,
    builtinStateTaxBps: stateTaxRateBps(taxState),
    effectiveStateTaxBps: effectiveStateTaxBps(taxState, taxRateOverrideBps),
    setupStep: row?.setupStep ?? 0,
    setupCompletedAt: row?.setupCompletedAt ? row.setupCompletedAt.toISOString() : null,
  };
}

function toAccountView(row: {
  id: string;
  userId: string;
  name: string;
  kind: string;
  subtype: string | null;
  balanceCents: number;
  createdAt: Date;
  updatedAt: Date;
}): ManualAssetAccountView {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    kind: row.kind as AssetKind,
    subtype: (row.subtype as AssetSubtype | null) ?? null,
    balanceCents: row.balanceCents,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Per-user financial profile and the checking, savings, investment, and retirement accounts added by hand.
 * Strictly owned by and private to `userId`.
 */
export class ProfileService {
  constructor(private readonly db: Db) {}

  async getProfile(userId: string): Promise<ProfileData> {
    const user = await this.db.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) throw new HttpError(404, 'User not found');

    const [profile, accounts] = await Promise.all([
      this.db.financialProfile.findUnique({ where: { userId } }),
      this.db.manualAssetAccount.findMany({ where: { userId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    ]);

    return {
      profile: toProfileView(userId, profile),
      accounts: accounts.map(toAccountView),
    };
  }

  async updateProfile(userId: string, input: ProfileUpdateInput, now: Date = new Date()): Promise<ProfileData> {
    const user = await this.db.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) throw new HttpError(404, 'User not found');

    const existing = await this.db.financialProfile.findUnique({ where: { userId } });
    const data: {
      minimumCashBufferCents?: number;
      incomeCents?: number | null;
      payFrequency?: string | null;
      bonusCents?: number | null;
      bonusMonthsJson?: string | null;
      taxState?: string | null;
      taxRateOverrideBps?: number | null;
      setupStep?: number;
      setupCompletedAt?: Date | null;
    } = {};

    if (input.incomeCents !== undefined) data.incomeCents = input.incomeCents;
    if (input.minimumCashBufferCents !== undefined) data.minimumCashBufferCents = input.minimumCashBufferCents;
    if (input.payFrequency !== undefined) data.payFrequency = input.payFrequency;
    if (input.bonusCents !== undefined) data.bonusCents = input.bonusCents;
    if (input.bonusMonths !== undefined) {
      data.bonusMonthsJson = input.bonusMonths ? JSON.stringify(input.bonusMonths) : null;
    }
    if (input.taxState !== undefined) data.taxState = input.taxState;
    if (input.taxRateOverrideBps !== undefined) data.taxRateOverrideBps = input.taxRateOverrideBps;
    if (input.setupStep !== undefined) data.setupStep = input.setupStep;
    if (input.completeSetup) data.setupCompletedAt = existing?.setupCompletedAt ?? now;

    await this.db.financialProfile.upsert({
      where: { userId },
      create: { userId, ...data },
      update: data,
    });

    return this.getProfile(userId);
  }

  async addAccount(userId: string, input: ManualAssetCreateInput): Promise<ManualAssetAccountView> {
    const user = await this.db.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) throw new HttpError(404, 'User not found');

    const created = await this.db.manualAssetAccount.create({
      data: {
        userId,
        name: input.name,
        kind: input.kind,
        subtype: input.subtype ?? null,
        balanceCents: input.balanceCents,
      },
    });
    return toAccountView(created);
  }

  async updateAccount(userId: string, accountId: string, changes: ManualAssetUpdateInput): Promise<ManualAssetAccountView | null> {
    const existing = await this.db.manualAssetAccount.findFirst({ where: { id: accountId, userId } });
    if (!existing) return null;

    const updated = await this.db.manualAssetAccount.update({
      where: { id: accountId },
      data: {
        ...(changes.name !== undefined ? { name: changes.name } : {}),
        ...(changes.kind !== undefined ? { kind: changes.kind } : {}),
        ...(changes.subtype !== undefined ? { subtype: changes.subtype } : {}),
        ...(changes.balanceCents !== undefined ? { balanceCents: changes.balanceCents } : {}),
      },
    });
    return toAccountView(updated);
  }

  async deleteAccount(userId: string, accountId: string): Promise<boolean> {
    const result = await this.db.manualAssetAccount.deleteMany({ where: { id: accountId, userId } });
    return result.count > 0;
  }
}
