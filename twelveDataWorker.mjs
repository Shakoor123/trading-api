import {
  getApiUsage,
  getRules,
  incrementApiUsage,
  listDevices,
  listEntries,
  upsertEntry,
} from './db.mjs';
import {
  aggregateCandles,
  calculateTradePnl,
  evaluateServerStrategy,
  roundPrice,
} from './strategyCore.mjs';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

export class TwelveDataWorker {
  constructor(db, apiKey) {
    this.db = db;
    this.apiKey = apiKey;
    this.candles5m = [];
    this.lastEvaluation = null;
    this.feedMode = 'INIT';
    this.ws = null;
    this.pollTimer = null;
    this.wsConnected = false;
    this.lastNotifiedSignalId = null;
    this.lastNotifiedApproachingId = null;
    this.initialSeedDone = false;
  }

  async sendExpoPush(title, body, data = {}) {
    const devices = listDevices(this.db);
    if (devices.length === 0) return { sent: 0 };

    const messages = devices
      .filter((d) => typeof d.token === 'string' && d.token.startsWith('ExponentPushToken'))
      .map((d) => ({
        to: d.token,
        sound: 'signal_alert.wav',
        channelId: 'xauusd-signals-v2',
        priority: 'high',
        title,
        body,
        data,
      }));

    if (messages.length === 0) return { sent: 0 };

    try {
      const res = await fetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(messages),
      });
      const json = await res.json();
      console.log(`[Push] Sent ${messages.length} notification(s):`, JSON.stringify(json));
      return { sent: messages.length, response: json };
    } catch (err) {
      console.error('[Push] Failed:', err?.message ?? err);
      return { sent: 0, error: String(err) };
    }
  }

  async seedHistoricalCandles() {
    const usage = getApiUsage(this.db);
    if (usage.restCalls >= 790) {
      console.warn('[TwelveData] Daily REST cap near 800, skipping seed');
      return;
    }

    const url = `https://api.twelvedata.com/time_series?symbol=XAU/USD&interval=5min&outputsize=420&apikey=${encodeURIComponent(
      this.apiKey
    )}`;
    const res = await fetch(url);
    incrementApiUsage(this.db);
    const json = await res.json();

    if (!Array.isArray(json.values)) {
      throw new Error(json.message || 'Invalid TwelveData time_series response');
    }

    this.candles5m = json.values
      .map((v) => {
        const open = roundPrice(parseFloat(v.open));
        const high = roundPrice(parseFloat(v.high));
        const low = roundPrice(parseFloat(v.low));
        const close = roundPrice(parseFloat(v.close));
        const estVol = Math.round(Math.max(250, (high - low) * 450));
        return {
          time: Math.floor(new Date(v.datetime.replace(' ', 'T') + 'Z').getTime() / 1000),
          open,
          high,
          low,
          close,
          volume: v.volume ? parseFloat(v.volume) : estVol,
        };
      })
      .reverse();

    console.log(`[TwelveData] Seeded ${this.candles5m.length} 5m candles`);
    this.runAnalysis(true);
  }

  applyPriceTick(rawPrice) {
    if (this.candles5m.length === 0) return;
    const price = roundPrice(rawPrice);
    const nowSec = Math.floor(Date.now() / 1000);
    const bucket = Math.floor(nowSec / 300) * 300;
    const last = this.candles5m[this.candles5m.length - 1];

    if (bucket > last.time) {
      this.candles5m = [
        ...this.candles5m.slice(-479),
        {
          time: bucket,
          open: last.close,
          high: Math.max(last.close, price),
          low: Math.min(last.close, price),
          close: price,
          volume: 120,
        },
      ];
    } else {
      this.candles5m[this.candles5m.length - 1] = {
        ...last,
        high: roundPrice(Math.max(last.high, price)),
        low: roundPrice(Math.min(last.low, price)),
        close: price,
        volume: last.volume + 25,
      };
    }

    this.runAnalysis(false);
  }

  runAnalysis(isInitial) {
    const rules = getRules(this.db);
    const entries = listEntries(this.db);

    // Compute current equity from resolved TAKEN entries
    let currentEquity = rules.startingBalance;
    for (const e of entries) {
      if (e.taken && e.outcome !== 'PENDING') {
        currentEquity = Math.round((currentEquity + e.pnlUsd) * 100) / 100;
      }
    }

    const candles15m = aggregateCandles(this.candles5m, 900);
    const evaluation = evaluateServerStrategy({
      candles15m,
      candles5m: this.candles5m,
      rules,
      currentEquity,
    });
    this.lastEvaluation = evaluation;

    // Auto-resolve any PENDING entries against live price
    const price = evaluation.currentPrice;
    for (const entry of entries) {
      if (entry.outcome !== 'PENDING') continue;
      const hitTP =
        entry.direction === 'BUY' ? price >= entry.takeProfit : price <= entry.takeProfit;
      const hitSL =
        entry.direction === 'BUY' ? price <= entry.stopLoss : price >= entry.stopLoss;
      if (!hitTP && !hitSL) continue;

      const exitPrice = hitTP ? entry.takeProfit : entry.stopLoss;
      const res = calculateTradePnl(
        entry.direction,
        entry.entryPrice,
        exitPrice,
        entry.stopLoss,
        entry.lotSize
      );
      upsertEntry(this.db, {
        ...entry,
        exitPrice,
        pnlUsd: res.pnlUsd,
        achievedRR: res.achievedRR,
        outcome: res.outcome,
        closedAt: Date.now(),
      });
    }

    if (isInitial && !this.initialSeedDone) {
      this.initialSeedDone = true;
      if (evaluation.activeSignal) {
        this.lastNotifiedSignalId = evaluation.activeSignal.id;
      }
      if (evaluation.approachingAlert) {
        this.lastNotifiedApproachingId = evaluation.approachingAlert.id;
      }
      return;
    }

    if (!rules.enableNotifications) return;

    // 1-5 min Pre-Entry Approaching Notification
    const appAlert = evaluation.approachingAlert;
    if (appAlert && this.lastNotifiedApproachingId !== appAlert.id) {
      this.lastNotifiedApproachingId = appAlert.id;
      this.sendExpoPush(
        `⏳ XAUUSD ${appAlert.direction} Setup in ${appAlert.etaMinutes}`,
        `Price: ${appAlert.currentPrice.toFixed(2)} | Zone: ${appAlert.targetZonePrice.toFixed(
          2
        )} ($${appAlert.distanceDollars.toFixed(2)} away) — Prepare 5m entry`,
        { type: 'PRE_ENTRY', alertId: appAlert.id }
      );
    }

    // Confirmed 5m Entry Notification + Auto-Store in SQLite Ledger
    const sig = evaluation.activeSignal;
    if (sig && this.lastNotifiedSignalId !== sig.id) {
      this.lastNotifiedSignalId = sig.id;
      upsertEntry(this.db, {
        id: `siglog-${Date.now()}`,
        signalId: sig.id,
        source: 'AUTO_SIGNAL',
        taken: false,
        createdAt: Date.now(),
        closedAt: Date.now(),
        direction: sig.direction,
        timeframe: '5m',
        entryPrice: sig.entryPrice,
        stopLoss: sig.stopLoss,
        takeProfit: sig.takeProfit1,
        exitPrice: sig.entryPrice,
        lotSize: sig.lotSize,
        riskUsd: sig.riskUsd,
        riskPercent: sig.riskPercent,
        pnlUsd: 0,
        achievedRR: 0,
        outcome: 'PENDING',
        setupTags: sig.confluenceTags,
        followedBias: true,
      });

      this.sendExpoPush(
        `🚨 XAUUSD ${sig.direction} 5m Entry Ready`,
        `Entry: ${sig.entryPrice.toFixed(2)} | SL: ${sig.stopLoss.toFixed(
          2
        )} (-$${sig.riskUsd.toFixed(0)}) | TP: ${sig.takeProfit1.toFixed(
          2
        )} (+$${sig.reward1Usd.toFixed(0)}) | Lots: ${sig.lotSize.toFixed(2)}`,
        { type: 'ENTRY', signalId: sig.id }
      );
    }
  }

  startRestPolling() {
    if (this.pollTimer) return;
    this.feedMode = 'REST_POLL';
    const poll = async () => {
      const rules = getRules(this.db);
      const usage = getApiUsage(this.db);
      if (usage.restCalls >= 785) {
        console.warn('[TwelveData] Daily 800 credit guard reached; pausing REST poll until 00:00 UTC');
        return;
      }
      try {
        const res = await fetch(
          `https://api.twelvedata.com/price?symbol=XAU/USD&apikey=${encodeURIComponent(
            this.apiKey
          )}`
        );
        incrementApiUsage(this.db);
        const json = await res.json();
        const parsed = parseFloat(json.price);
        if (!isNaN(parsed) && parsed > 0) {
          this.applyPriceTick(parsed);
        }
      } catch (err) {
        console.warn('[TwelveData] Poll error:', err?.message ?? err);
      }
    };

    const rules = getRules(this.db);
    const intervalMs = Math.max(115, rules.pollIntervalSeconds ?? 150) * 1000;
    console.log(`[TwelveData] Starting rate-limited REST polling every ${intervalMs / 1000}s`);
    this.pollTimer = setInterval(poll, intervalMs);
  }

  async start() {
    try {
      await this.seedHistoricalCandles();
    } catch (err) {
      console.error('[TwelveData] Seed error:', err?.message ?? err);
    }

    // Try 1/1 WebSocket connection first (uses 0 REST credits/min if allowed on plan)
    try {
      const ws = new WebSocket(
        `wss://ws.twelvedata.com/v1/quotes/price?apikey=${encodeURIComponent(this.apiKey)}`
      );
      this.ws = ws;
      ws.onopen = () => {
        ws.send(JSON.stringify({ action: 'subscribe', params: { symbols: 'XAU/USD' } }));
        this.feedMode = 'WS_CONNECTED';
        console.log('[TwelveData] WebSocket connected');
      };
      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.event === 'price' && typeof msg.price === 'number') {
            this.wsConnected = true;
            this.applyPriceTick(msg.price);
          } else if (msg.status === 'error' && !this.wsConnected) {
            console.log('[TwelveData] WS unavailable on plan, switching to rate-limited REST poll');
            this.startRestPolling();
          }
        } catch {
          // ignore
        }
      };
      ws.onerror = () => {
        if (!this.wsConnected) this.startRestPolling();
      };
      ws.onclose = () => {
        if (!this.wsConnected) this.startRestPolling();
      };
    } catch {
      this.startRestPolling();
    }
  }
}
