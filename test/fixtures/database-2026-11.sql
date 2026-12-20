-- The tables of a database from November 2026, before logins existed. Only the definitions, no rows.
-- Used by test/oldDatabase.test.ts. Don't update it when the schema changes: it has to stay old.

CREATE TABLE "User" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "displayName" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE "Account" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "connectionId" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "officialName" TEXT,
    "mask" TEXT,
    "type" TEXT NOT NULL,
    "subtype" TEXT,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "isClosed" BOOLEAN NOT NULL DEFAULT false,
    "currentBalanceCents" INTEGER,
    "availableBalanceCents" INTEGER,
    "creditLimitCents" INTEGER,
    "balanceAsOf" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL, "apyBps" INTEGER,
    CONSTRAINT "Account_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "Connection" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "BalanceSnapshot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "accountId" TEXT NOT NULL,
    "currentCents" INTEGER,
    "availableCents" INTEGER,
    "limitCents" INTEGER,
    "capturedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BalanceSnapshot_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "Transaction" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "accountId" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "date" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "merchantName" TEXT,
    "category" TEXT,
    "pending" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL, "categoryDetailed" TEXT,
    CONSTRAINT "Transaction_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "DebtProfile" (
    "accountId" TEXT NOT NULL PRIMARY KEY,
    "aprBps" INTEGER,
    "aprsJson" TEXT,
    "minimumPaymentCents" INTEGER,
    "nextPaymentDueDate" TEXT,
    "lastStatementBalanceCents" INTEGER,
    "lastStatementDate" TEXT,
    "lastPaymentCents" INTEGER,
    "lastPaymentDate" TEXT,
    "isOverdue" BOOLEAN,
    "updatedAt" DATETIME NOT NULL, "loanDetailsJson" TEXT,
    CONSTRAINT "DebtProfile_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "ManualDebtTerms" (
    "accountId" TEXT NOT NULL PRIMARY KEY,
    "aprBps" INTEGER,
    "minimumPaymentCents" INTEGER,
    "paymentDueDay" INTEGER,
    "notes" TEXT,
    "updatedAt" DATETIME NOT NULL, "paymentMatch" TEXT,
    CONSTRAINT "ManualDebtTerms_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "SimulationForm" (
    "id" TEXT NOT NULL PRIMARY KEY DEFAULT 'household',
    "formJson" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE "SimulationRun" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "status" TEXT NOT NULL,
    "formJson" TEXT NOT NULL,
    "inputsJson" TEXT NOT NULL,
    "resultsJson" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE "Connection" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "institutionId" TEXT,
    "institutionName" TEXT NOT NULL,
    "accessTokenCiphertext" TEXT,
    "status" TEXT NOT NULL DEFAULT 'active',
    "statusReason" TEXT,
    "transactionsCursor" TEXT,
    "lastSyncedAt" DATETIME,
    "lastSyncError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Connection_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "Account_connectionId_externalId_key" ON "Account"("connectionId", "externalId");

CREATE INDEX "BalanceSnapshot_accountId_capturedAt_idx" ON "BalanceSnapshot"("accountId", "capturedAt");

CREATE INDEX "Transaction_accountId_date_idx" ON "Transaction"("accountId", "date");

CREATE UNIQUE INDEX "Transaction_accountId_externalId_key" ON "Transaction"("accountId", "externalId");

CREATE INDEX "Connection_userId_idx" ON "Connection"("userId");

CREATE UNIQUE INDEX "Connection_provider_externalId_key" ON "Connection"("provider", "externalId");
