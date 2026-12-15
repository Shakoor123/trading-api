import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'xauusd.db');

export const DEFAULT_RULES = {
  startingBalance: 5000,
  riskPercent: 0.5,
  targetRR1: 2.0,
  targetRR2: 3.0,
  enableSessionFilter: false,
  sessionStartUtc: 7,
  sessionEndUtc: 17,
  enableAtrGuard: true,
  atrMin: 0.6,
  atrMax: 12.0,
  emaFastPeriod: 20,
  emaSlowPeriod: 50,
  wickRejectionMinRatio: 0.5,
  enableNotifications: true,
  pollIntervalSeconds: 150, // 576 calls/day (< 800/day TwelveData free limit)
  spreadDollars: 0.28,
};

export function createDatabase(dbPath = DB_PATH) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS rules (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      data TEXT NOT NULL,
      updatedAt INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS entries (
      id TEXT PRIMARY KEY,
      signalId TEXT UNIQUE,
      source TEXT NOT NULL,
      taken INTEGER NOT NULL DEFAULT 0,
      createdAt INTEGER NOT NULL,
      closedAt INTEGER NOT NULL,
      direction TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      entryPrice REAL NOT NULL,
      stopLoss REAL NOT NULL,
      takeProfit REAL NOT NULL,
      exitPrice REAL NOT NULL,
      lotSize REAL NOT NULL,
      riskUsd REAL NOT NULL,
      riskPercent REAL NOT NULL,
      pnlUsd REAL NOT NULL,
      achievedRR REAL NOT NULL,
      outcome TEXT NOT NULL,
      setupTags TEXT NOT NULL,
      followedBias INTEGER NOT NULL DEFAULT 1,
      notes TEXT
    );

    CREATE TABLE IF NOT EXISTS devices (
      token TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      updatedAt INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS api_usage (
      dayUtc TEXT PRIMARY KEY,
      restCalls INTEGER NOT NULL DEFAULT 0,
      lastCallAt INTEGER NOT NULL DEFAULT 0
    );
  `);

  // Seed default rules if not present
  const existingRules = db.prepare('SELECT data FROM rules WHERE id = 1').get();
  if (!existingRules) {
    db.prepare('INSERT INTO rules (id, data, updatedAt) VALUES (1, ?, ?)').run(
      JSON.stringify(DEFAULT_RULES),
      Date.now()
    );
  }

  return db;
}

export function getRules(db) {
  const row = db.prepare('SELECT data FROM rules WHERE id = 1').get();
  if (!row) return { ...DEFAULT_RULES };
  try {
    return { ...DEFAULT_RULES, ...JSON.parse(row.data) };
  } catch {
    return { ...DEFAULT_RULES };
  }
}

export function updateRules(db, partial) {
  const current = getRules(db);
  const next = {
    ...current,
    ...partial,
    startingBalance: Math.max(100, Number(partial.startingBalance ?? current.startingBalance) || 5000),
    riskPercent: Math.max(0.05, Number(partial.riskPercent ?? current.riskPercent) || 0.5),
    targetRR1: Math.max(1, Number(partial.targetRR1 ?? current.targetRR1) || 2.0),
    targetRR2: Math.max(1.5, Number(partial.targetRR2 ?? current.targetRR2) || 3.0),
    sessionStartUtc: Math.min(23, Math.max(0, Number(partial.sessionStartUtc ?? current.sessionStartUtc) || 0)),
    sessionEndUtc: Math.min(24, Math.max(1, Number(partial.sessionEndUtc ?? current.sessionEndUtc) || 24)),
    emaFastPeriod: Math.max(5, Math.min(100, Number(partial.emaFastPeriod ?? current.emaFastPeriod) || 20)),
    emaSlowPeriod: Math.max(10, Math.min(200, Number(partial.emaSlowPeriod ?? current.emaSlowPeriod) || 50)),
    wickRejectionMinRatio: Math.max(0.2, Math.min(0.85, Number(partial.wickRejectionMinRatio ?? current.wickRejectionMinRatio) || 0.5)),
    pollIntervalSeconds: Math.max(115, Number(partial.pollIntervalSeconds ?? current.pollIntervalSeconds) || 150),
  };

  db.prepare('UPDATE rules SET data = ?, updatedAt = ? WHERE id = 1').run(
    JSON.stringify(next),
    Date.now()
  );
  return next;
}

export function listEntries(db) {
  const rows = db
    .prepare('SELECT * FROM entries ORDER BY createdAt DESC LIMIT 500')
    .all();
  return rows.map((r) => ({
    id: r.id,
    signalId: r.signalId || undefined,
    source: r.source,
    taken: r.taken === 1,
    createdAt: r.createdAt,
    closedAt: r.closedAt,
    direction: r.direction,
    timeframe: r.timeframe,
    entryPrice: r.entryPrice,
    stopLoss: r.stopLoss,
    takeProfit: r.takeProfit,
    exitPrice: r.exitPrice,
    lotSize: r.lotSize,
    riskUsd: r.riskUsd,
    riskPercent: r.riskPercent,
    pnlUsd: r.pnlUsd,
    achievedRR: r.achievedRR,
    outcome: r.outcome,
    setupTags: JSON.parse(r.setupTags || '[]'),
    followedBias: r.followedBias === 1,
    notes: r.notes || undefined,
  }));
}

export function upsertEntry(db, entry) {
  db.prepare(`
    INSERT INTO entries (
      id, signalId, source, taken, createdAt, closedAt, direction, timeframe,
      entryPrice, stopLoss, takeProfit, exitPrice, lotSize, riskUsd, riskPercent,
      pnlUsd, achievedRR, outcome, setupTags, followedBias, notes
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?
    )
    ON CONFLICT(id) DO UPDATE SET
      taken = excluded.taken,
      closedAt = excluded.closedAt,
      exitPrice = excluded.exitPrice,
      pnlUsd = excluded.pnlUsd,
      achievedRR = excluded.achievedRR,
      outcome = excluded.outcome,
      notes = excluded.notes
  `).run(
    entry.id,
    entry.signalId ?? null,
    entry.source ?? 'AUTO_SIGNAL',
    entry.taken ? 1 : 0,
    entry.createdAt,
    entry.closedAt,
    entry.direction,
    entry.timeframe,
    entry.entryPrice,
    entry.stopLoss,
    entry.takeProfit,
    entry.exitPrice,
    entry.lotSize,
    entry.riskUsd,
    entry.riskPercent,
    entry.pnlUsd,
    entry.achievedRR,
    entry.outcome,
    JSON.stringify(entry.setupTags ?? []),
    entry.followedBias ? 1 : 0,
    entry.notes ?? null
  );
}

export function toggleEntryTaken(db, id) {
  const row = db.prepare('SELECT taken FROM entries WHERE id = ?').get(id);
  if (!row) return null;
  const nextTaken = row.taken === 1 ? 0 : 1;
  db.prepare('UPDATE entries SET taken = ? WHERE id = ?').run(nextTaken, id);
  return nextTaken === 1;
}

export function deleteEntry(db, id) {
  db.prepare('DELETE FROM entries WHERE id = ?').run(id);
}

export function registerDevice(db, token, platform = 'android') {
  db.prepare(`
    INSERT INTO devices (token, platform, updatedAt) VALUES (?, ?, ?)
    ON CONFLICT(token) DO UPDATE SET platform = excluded.platform, updatedAt = excluded.updatedAt
  `).run(token, platform, Date.now());
}

export function listDevices(db) {
  return db.prepare('SELECT token, platform, updatedAt FROM devices').all();
}

export function incrementApiUsage(db) {
  const dayUtc = new Date().toISOString().slice(0, 10);
  const now = Date.now();
  const row = db.prepare('SELECT restCalls FROM api_usage WHERE dayUtc = ?').get(dayUtc);
  const next = (row?.restCalls ?? 0) + 1;
  db.prepare(`
    INSERT INTO api_usage (dayUtc, restCalls, lastCallAt) VALUES (?, ?, ?)
    ON CONFLICT(dayUtc) DO UPDATE SET restCalls = excluded.restCalls, lastCallAt = excluded.lastCallAt
  `).run(dayUtc, next, now);
  return { dayUtc, restCalls: next, dailyLimit: 800 };
}

export function getApiUsage(db) {
  const dayUtc = new Date().toISOString().slice(0, 10);
  const row = db.prepare('SELECT restCalls, lastCallAt FROM api_usage WHERE dayUtc = ?').get(dayUtc);
  return { dayUtc, restCalls: row?.restCalls ?? 0, dailyLimit: 800, lastCallAt: row?.lastCallAt ?? 0 };
}
