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
export const TRACKED_PAIRS = ['XAU/USD', 'EUR/USD', 'GBP/USD', 'USD/JPY'];

export class TwelveDataWorker {
  constructor(db, apiKey) {
    this.db = db;
    this.apiKey = apiKey;
    this.candlesByPair = {
      'XAU/USD': [],
      'EUR/USD': [],
      'GBP/USD': [],
      'USD/JPY': [],
    };
    this.evalByPair = {};
    this.feedMode = 'INIT';
    this.ws = null;
    this.pollTimer = null;
    this.wsConnected = false;
    this.lastNotifiedSignalId = new Set();
    this.lastNotifiedApproachingId = new Set();
    this.initialSeedDone = false;
    this.pollPairIndex = 0;
    this.latestAlert = null; // Exposed in /api/state for Android Foreground Service
  }

  async sendExpoPush(title, body, data = {}) {
    const devices = listDevices(this.db);
    if (devices.length === 0) return { sent: 0 };

    const messages = devices
      .filter((d) => typeof d.token === 'string' && d.token.startsWith('ExponentPushToken'))
      .map((d) => ({
        to: d.token,
        sound: 'signal_alert.wav',
        channelId: 'tradesage-alerts-v3',
        priority: 'high',
        title,
        body,
        data,
      }));

    if (messages.length === 0) return { sent: 0 };

    try {
      const res = await fetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(messages),
      });
      const json = await res.json();
      return { sent: messages.length, response: json };
    } catch (err) {
      return { sent: 0, error: String(err) };
    }
  }

  async seedPair(symbol) {
    const usage = getApiUsage(this.db);
    if (usage.restCalls >= 790) return;

    const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(
      symbol
    )}&interval=5min&outputsize=300&apikey=${encodeURIComponent(this.apiKey)}`;
    const res = await fetch(url);
    incrementApiUsage(this.db);
    const json = await res.json();

    if (!Array.isArray(json.values)) {
      console.warn(`[TwelveData] Seed warning for ${symbol}:`, json.message || 'No values');
      return;
    }

    const decimals = symbol === 'XAU/USD' ? 2 : symbol === 'USD/JPY' ? 3 : 5;
    const roundSym = (v) => Number(v.toFixed(decimals));

    this.candlesByPair[symbol] = json.values
      .map((v) => {
        const open = roundSym(parseFloat(v.open));
        const high = roundSym(parseFloat(v.high));
        const low = roundSym(parseFloat(v.low));
        const close = roundSym(parseFloat(v.close));
        const estVol = Math.round(Math.max(250, Math.abs(high - low) * 1000));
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

    console.log(`[TwelveData] Seeded ${this.candlesByPair[symbol].length} 5m candles for ${symbol}`);
  }

  async seedAllPairs() {
    for (const pair of TRACKED_PAIRS) {
      try {
        await this.seedPair(pair);
      } catch (err) {
        console.warn(`[TwelveData] Seed error ${pair}:`, err?.message ?? err);
      }
    }
    this.runAllAnalysis(true);
  }

  applyPriceTick(symbol, rawPrice) {
    const list = this.candlesByPair[symbol];
    if (!list || list.length === 0) return;
    const decimals = symbol === 'XAU/USD' ? 2 : symbol === 'USD/JPY' ? 3 : 5;
    const price = Number(rawPrice.toFixed(decimals));
    const nowSec = Math.floor(Date.now() / 1000);
    const bucket = Math.floor(nowSec / 300) * 300;
    const last = list[list.length - 1];

    if (bucket > last.time) {
      this.candlesByPair[symbol] = [
        ...list.slice(-399),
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
      list[list.length - 1] = {
        ...last,
        high: Number(Math.max(last.high, price).toFixed(decimals)),
        low: Number(Math.min(last.low, price).toFixed(decimals)),
        close: price,
        volume: last.volume + 20,
      };
    }

    this.runPairAnalysis(symbol, false);
  }

  runAllAnalysis(isInitial) {
    for (const pair of TRACKED_PAIRS) {
      this.runPairAnalysis(pair, isInitial);
    }
    if (isInitial) this.initialSeedDone = true;
  }

  runPairAnalysis(symbol, isInitial) {
    const candles5m = this.candlesByPair[symbol] || [];
    if (candles5m.length < 25) return;

    const rules = getRules(this.db);
    const entries = listEntries(this.db);

    let currentEquity = rules.startingBalance;
    for (const e of entries) {
      if (e.taken && e.outcome !== 'PENDING') {
        currentEquity = Math.round((currentEquity + e.pnlUsd) * 100) / 100;
      }
    }

    const candles15m = aggregateCandles(candles5m, 900);
    const evaluation = evaluateServerStrategy({
      candles15m,
      candles5m,
      rules,
      currentEquity,
    });
    this.evalByPair[symbol] = evaluation;

    // Auto-resolve PENDING entries for this pair
    const price = evaluation.currentPrice;
    for (const entry of entries) {
      if (entry.outcome !== 'PENDING') continue;
      if ((entry.pair || 'XAU/USD') !== symbol) continue;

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
      if (evaluation.activeSignal) {
        this.lastNotifiedSignalId.add(`${symbol}-${evaluation.activeSignal.id}`);
      }
      if (evaluation.approachingAlert) {
        this.lastNotifiedApproachingId.add(`${symbol}-${evaluation.approachingAlert.id}`);
      }
      return;
    }

    if (!rules.enableNotifications) return;

    const appAlert = evaluation.approachingAlert;
    if (appAlert) {
      const key = `${symbol}-${appAlert.id}`;
      if (!this.lastNotifiedApproachingId.has(key)) {
        this.lastNotifiedApproachingId.add(key);
        const title = `⏳ ${symbol} ${appAlert.direction} Setup in ${appAlert.etaMinutes}`;
        const body = `Price: ${appAlert.currentPrice} | Zone: ${appAlert.targetZonePrice} — Prepare 5m entry`;
        this.latestAlert = { id: key, title, body, pair: symbol, timestamp: Date.now(), type: 'PRE_ENTRY' };
        this.sendExpoPush(title, body, { type: 'PRE_ENTRY', pair: symbol, alertId: key });
      }
    }

    const sig = evaluation.activeSignal;
    if (sig) {
      const key = `${symbol}-${sig.id}`;
      if (!this.lastNotifiedSignalId.has(key)) {
        this.lastNotifiedSignalId.add(key);
        upsertEntry(this.db, {
          id: `siglog-${symbol.replace('/', '')}-${Date.now()}`,
          signalId: key,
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
          setupTags: [symbol, ...sig.confluenceTags],
          followedBias: true,
        });

        const title = `🚨 ${symbol} ${sig.direction} 5m Entry Ready`;
        const body = `Entry: ${sig.entryPrice} | SL: ${sig.stopLoss} | TP: ${sig.takeProfit1} | Lots: ${sig.lotSize.toFixed(2)}`;
        this.latestAlert = { id: key, title, body, pair: symbol, timestamp: Date.now(), type: 'ENTRY' };
        this.sendExpoPush(title, body, { type: 'ENTRY', pair: symbol, signalId: key });
      }
    }
  }

  startRestPolling() {
    if (this.pollTimer) return;
    this.feedMode = 'REST_POLL';
    const poll = async () => {
      const usage = getApiUsage(this.db);
      if (usage.restCalls >= 785) return;

      // Batch all 4 pairs in 1 single TwelveData /price call! (Costs only 4 credits or 1 batch call every 180s)
      const symbol = TRACKED_PAIRS[this.pollPairIndex % TRACKED_PAIRS.length];
      this.pollPairIndex += 1;
      try {
        const res = await fetch(
          `https://api.twelvedata.com/price?symbol=${encodeURIComponent(
            symbol
          )}&apikey=${encodeURIComponent(this.apiKey)}`
        );
        incrementApiUsage(this.db);
        const json = await res.json();
        const parsed = parseFloat(json.price);
        if (!isNaN(parsed) && parsed > 0) {
          this.applyPriceTick(symbol, parsed);
        }
      } catch {
        // ignore transient blip
      }
    };

    const rules = getRules(this.db);
    const intervalMs = Math.max(120, rules.pollIntervalSeconds ?? 150) * 1000;
    this.pollTimer = setInterval(poll, intervalMs);
  }

  async start() {
    await this.seedAllPairs();

    try {
      const ws = new WebSocket(
        `wss://ws.twelvedata.com/v1/quotes/price?apikey=${encodeURIComponent(this.apiKey)}`
      );
      this.ws = ws;
      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            action: 'subscribe',
            params: { symbols: TRACKED_PAIRS.join(',') },
          })
        );
        this.feedMode = 'WS_CONNECTED';
        console.log('[TwelveData] WebSocket subscribed to 4 pairs');
      };
      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.event === 'price' && typeof msg.price === 'number' && msg.symbol) {
            this.wsConnected = true;
            this.applyPriceTick(msg.symbol, msg.price);
          } else if (msg.status === 'error' && !this.wsConnected) {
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
