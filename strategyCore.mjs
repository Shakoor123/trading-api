export function roundPrice(price) {
  const abs = Math.abs(price);
  if (abs > 0 && abs < 10) {
    return Math.round(price * 100000) / 100000;
  }
  if (abs >= 10 && abs < 500) {
    return Math.round(price * 1000) / 1000;
  }
  return Math.round(price * 100) / 100;
}

export function aggregateCandles(candles, targetStepSeconds) {
  if (candles.length === 0 || targetStepSeconds <= 300) return candles;
  const grouped = new Map();
  for (const c of candles) {
    const bucket = Math.floor(c.time / targetStepSeconds) * targetStepSeconds;
    const existing = grouped.get(bucket);
    if (!existing) {
      grouped.set(bucket, {
        time: bucket,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      });
    } else {
      existing.high = roundPrice(Math.max(existing.high, c.high));
      existing.low = roundPrice(Math.min(existing.low, c.low));
      existing.close = c.close;
      existing.volume += c.volume;
    }
  }
  return Array.from(grouped.values()).sort((a, b) => a.time - b.time);
}

export function calculateEMA(candles, period) {
  if (candles.length === 0 || period <= 0) return [];
  const multiplier = 2 / (period + 1);
  const result = [];
  const seedCount = Math.min(period, candles.length);
  let seedSum = 0;
  for (let i = 0; i < seedCount; i++) seedSum += candles[i].close;
  let prevEma = seedSum / seedCount;

  for (let i = 0; i < candles.length; i++) {
    if (i < seedCount - 1) {
      let partial = 0;
      for (let j = 0; j <= i; j++) partial += candles[j].close;
      const val = partial / (i + 1);
      result.push({ time: candles[i].time, value: roundPrice(val) });
      if (i === seedCount - 2) prevEma = val;
    } else if (i === seedCount - 1) {
      result.push({ time: candles[i].time, value: roundPrice(prevEma) });
    } else {
      const ema = (candles[i].close - prevEma) * multiplier + prevEma;
      prevEma = ema;
      result.push({ time: candles[i].time, value: roundPrice(ema) });
    }
  }
  return result;
}

const VWAP_RESET_OFFSET_SECONDS = 2 * 3600 + 15 * 60; // 3:15 AM IST (21:45 UTC)

export function calculateSessionVWAP(candles) {
  if (candles.length === 0) return [];
  const result = [];
  let currentDay = -1;
  let cumPV = 0;
  let cumVol = 0;
  for (const c of candles) {
    const day = Math.floor((c.time + VWAP_RESET_OFFSET_SECONDS) / 86400);
    if (day !== currentDay) {
      currentDay = day;
      cumPV = 0;
      cumVol = 0;
    }
    const tp = (c.high + c.low + c.close) / 3;
    const vol = c.volume > 0 ? c.volume : 1;
    cumPV += tp * vol;
    cumVol += vol;
    result.push({
      time: c.time,
      value: roundPrice(cumVol > 0 ? cumPV / cumVol : tp),
    });
  }
  return result;
}

export function calculateATR(candles, period = 14) {
  if (candles.length < 2) return { currentAtr: 2.5, atrAverage: 2.5 };
  const trs = [];
  for (let i = 0; i < candles.length; i++) {
    if (i === 0) trs.push(candles[i].high - candles[i].low);
    else {
      const pc = candles[i - 1].close;
      trs.push(
        Math.max(
          candles[i].high - candles[i].low,
          Math.abs(candles[i].high - pc),
          Math.abs(candles[i].low - pc)
        )
      );
    }
  }
  const initCount = Math.min(period, trs.length);
  let atr = trs.slice(0, initCount).reduce((a, b) => a + b, 0) / initCount;
  const series = [];
  for (let i = 0; i < candles.length; i++) {
    if (i < initCount) {
      const p = trs.slice(0, i + 1).reduce((a, b) => a + b, 0) / (i + 1);
      series.push(roundPrice(p));
      if (i === initCount - 1) atr = p;
    } else {
      atr = (atr * (period - 1) + trs[i]) / period;
      series.push(roundPrice(atr));
    }
  }
  const currentAtr = series[series.length - 1] ?? 2.5;
  const slice = series.slice(-Math.min(40, series.length));
  const atrAverage = slice.reduce((a, b) => a + b, 0) / Math.max(1, slice.length);
  return { currentAtr: roundPrice(currentAtr), atrAverage: roundPrice(atrAverage) };
}

export function detectSwingLevels(candles, lookback = 20) {
  if (candles.length < 5) return { swingHigh: null, swingLow: null };
  const window = candles.slice(0, -1).slice(-lookback);
  let high = window[0].high;
  let low = window[0].low;
  for (const c of window) {
    if (c.high > high) high = c.high;
    if (c.low < low) low = c.low;
  }
  return { swingHigh: roundPrice(high), swingLow: roundPrice(low) };
}

export function calculateXauusdPosition({
  accountBalance,
  riskPercent,
  direction,
  entryPrice,
  stopLoss,
  targetRR1 = 2.0,
  targetRR2 = 3.0,
}) {
  const riskUsd = Math.round(Math.max(0, accountBalance) * (Math.max(0.05, riskPercent) / 100) * 100) / 100;
  const slDistanceDollars = Math.max(0.5, roundPrice(Math.abs(entryPrice - stopLoss)));
  const lotSize = Math.max(0.01, Math.round((riskUsd / (slDistanceDollars * 100)) * 100) / 100);
  const mult = direction === 'BUY' ? 1 : -1;
  return {
    riskUsd,
    slDistanceDollars,
    lotSize,
    takeProfit1: roundPrice(entryPrice + mult * slDistanceDollars * targetRR1),
    takeProfit2: roundPrice(entryPrice + mult * slDistanceDollars * targetRR2),
    reward1Usd: Math.round(riskUsd * targetRR1 * 100) / 100,
    reward2Usd: Math.round(riskUsd * targetRR2 * 100) / 100,
  };
}

export function calculateTradePnl(direction, entryPrice, exitPrice, stopLoss, lotSize) {
  const diff = direction === 'BUY' ? exitPrice - entryPrice : entryPrice - exitPrice;
  const pnlUsd = Math.round(diff * lotSize * 100 * 100) / 100;
  const slDist = Math.max(0.01, Math.abs(entryPrice - stopLoss));
  const achievedRR = Math.round((diff / slDist) * 100) / 100;
  let outcome = 'BREAKEVEN';
  if (pnlUsd > 0.5) outcome = 'WIN';
  else if (pnlUsd < -0.5) outcome = 'LOSS';
  return { pnlUsd, achievedRR, outcome };
}

export function getTradingSession(unixSeconds, startUtc = 7, endUtc = 17) {
  const hourUtc = new Date(unixSeconds * 1000).getUTCHours();
  let session = 'OFF_HOURS';
  if (hourUtc >= 7 && hourUtc < 12) session = 'LONDON';
  else if (hourUtc >= 12 && hourUtc < 17) session = 'NY_OVERLAP';
  else if (hourUtc >= 17 && hourUtc < 21) session = 'NEW_YORK';
  else if (hourUtc >= 0 && hourUtc < 7) session = 'ASIAN';

  const isHighVolumeSession =
    startUtc <= endUtc
      ? hourUtc >= startUtc && hourUtc < endUtc
      : hourUtc >= startUtc || hourUtc < endUtc;

  return { session, isHighVolumeSession };
}

export function evaluateServerStrategy({ candles15m, candles5m, rules, currentEquity }) {
  if (candles15m.length < 25 || candles5m.length < 25) {
    const price = candles5m[candles5m.length - 1]?.close ?? 2740;
    const { session, isHighVolumeSession } = getTradingSession(
      Math.floor(Date.now() / 1000),
      rules.sessionStartUtc,
      rules.sessionEndUtc
    );
    return {
      bias: 'WAIT - NO SETUP',
      session,
      isHighVolumeSession,
      atrWithinBounds: true,
      currentPrice: price,
      ema20Current: price,
      ema50Current: price,
      vwapCurrent: price,
      atr14: 2.5,
      activeSignal: null,
      approachingAlert: null,
      checklist: {
        trendAligned: false,
        vwapAligned: false,
        emaSlopeAligned: false,
        liquiditySwept: false,
        rejectionConfirmed: false,
        sessionValid: !rules.enableSessionFilter || isHighVolumeSession,
        atrValid: true,
      },
    };
  }

  const emaFast15m = calculateEMA(candles15m, rules.emaFastPeriod);
  const emaSlow15m = calculateEMA(candles15m, rules.emaSlowPeriod);
  const vwap15m = calculateSessionVWAP(candles15m);
  const { currentAtr: atr14_15m, atrAverage } = calculateATR(candles15m, 14);
  const { swingHigh, swingLow } = detectSwingLevels(candles15m, 20);

  const emaFast5m = calculateEMA(candles5m, rules.emaFastPeriod);
  const emaSlow5m = calculateEMA(candles5m, rules.emaSlowPeriod);
  const { currentAtr: atr14_5m } = calculateATR(candles5m, 14);

  const active5m = candles5m[candles5m.length - 1];
  const prev5m = candles5m[candles5m.length - 2];
  const currentPrice = active5m.close;

  const ema20_15m = emaFast15m[emaFast15m.length - 1]?.value ?? currentPrice;
  const ema50_15m = emaSlow15m[emaSlow15m.length - 1]?.value ?? currentPrice;
  const vwap_15m = vwap15m[vwap15m.length - 1]?.value ?? currentPrice;
  const ema20Slope =
    emaFast15m.length >= 4
      ? emaFast15m[emaFast15m.length - 1].value - emaFast15m[emaFast15m.length - 4].value
      : 0;

  const ema20_5m = emaFast5m[emaFast5m.length - 1]?.value ?? currentPrice;
  const ema50_5m = emaSlow5m[emaSlow5m.length - 1]?.value ?? currentPrice;

  const { session, isHighVolumeSession } = getTradingSession(
    active5m.time,
    rules.sessionStartUtc,
    rules.sessionEndUtc
  );

  const atrUpper = Math.max(rules.atrMax ?? 12.0, atrAverage * 2.2);
  const atrWithinBounds = atr14_15m >= (rules.atrMin ?? 0.6) && atr14_15m <= atrUpper;

  const sessionValid = !rules.enableSessionFilter || isHighVolumeSession;
  const atrValid = !rules.enableAtrGuard || atrWithinBounds;

  const isBullishBias =
    currentPrice > vwap_15m && ema20_15m > ema50_15m && ema20Slope > 0;
  const isBearishBias =
    currentPrice < vwap_15m && ema20_15m < ema50_15m && ema20Slope < 0;

  let bias = 'WAIT - NO SETUP';
  if (isBullishBias) bias = 'BULLISH BIAS';
  else if (isBearishBias) bias = 'BEARISH BIAS';

  const minWickRatio = rules.wickRejectionMinRatio ?? 0.5;
  let activeSignal = null;
  let approachingAlert = null;
  let liquiditySwept = false;
  let rejectionConfirmed = false;

  const candidates = [
    { candle: active5m, isLive: true },
    { candle: prev5m, isLive: false },
  ];

  for (const { candle, isLive } of candidates) {
    const range = candle.high - candle.low;
    if (range < 0.35) continue;

    const bodyBottom = Math.min(candle.open, candle.close);
    const bodyTop = Math.max(candle.open, candle.close);
    const lowerWickRatio = (bodyBottom - candle.low) / range;
    const upperWickRatio = (candle.high - bodyTop) / range;

    if (isBullishBias) {
      const sweptSSL = swingLow !== null && candle.low < swingLow && candle.close > swingLow;
      const dippedEma =
        candle.low <= Math.max(ema20_5m, ema50_5m, ema20_15m) && candle.close > ema20_5m;
      const strongRej = lowerWickRatio > minWickRatio && candle.close >= candle.open - range * 0.15;

      if (sweptSSL || dippedEma) liquiditySwept = true;
      if (strongRej) rejectionConfirmed = true;

      if ((sweptSSL || dippedEma) && strongRej && !activeSignal && sessionValid && atrValid) {
        const atrBuffer = Math.max(0.5, roundPrice(atr14_5m * 0.25));
        const stopLoss = roundPrice(candle.low - atrBuffer);
        const entryPrice = roundPrice(currentPrice);
        const sizing = calculateXauusdPosition({
          accountBalance: currentEquity,
          riskPercent: rules.riskPercent,
          direction: 'BUY',
          entryPrice,
          stopLoss,
          targetRR1: rules.targetRR1,
          targetRR2: rules.targetRR2,
        });
        activeSignal = {
          id: `sig-buy-5m-${candle.time}`,
          timestamp: candle.time,
          direction: 'BUY',
          timeframe: '5m',
          entryPrice,
          stopLoss,
          takeProfit1: sizing.takeProfit1,
          takeProfit2: sizing.takeProfit2,
          riskPercent: rules.riskPercent,
          riskUsd: sizing.riskUsd,
          reward1Usd: sizing.reward1Usd,
          reward2Usd: sizing.reward2Usd,
          lotSize: sizing.lotSize,
          slDistanceDollars: sizing.slDistanceDollars,
          sweptLevelPrice: sweptSSL ? swingLow : roundPrice(ema20_5m),
          sweptLevelType: 'SSL',
          wickRejectionRatio: Math.round(lowerWickRatio * 100),
          atr14: atr14_15m,
          session,
          confluenceTags: [
            '15m Bias Aligned',
            'VWAP Confluent',
            sweptSSL ? '5m SSL Swept' : '5m EMA Zone Tap',
            isLive ? 'Live 5m Wick' : '5m Close Confirmed',
          ],
          reason: sweptSSL
            ? `15m Bullish Bias + 5m SSL sweep (${swingLow.toFixed(2)}) with ${Math.round(lowerWickRatio * 100)}% lower wick.`
            : `15m Bullish Bias + 5m EMA zone tap & ${Math.round(lowerWickRatio * 100)}% rejection wick.`,
          isLiveWickTrigger: isLive,
        };
      }
    } else if (isBearishBias) {
      const sweptBSL = swingHigh !== null && candle.high > swingHigh && candle.close < swingHigh;
      const tappedEma =
        candle.high >= Math.min(ema20_5m, ema50_5m, ema20_15m) && candle.close < ema20_5m;
      const strongRej = upperWickRatio > minWickRatio && candle.close <= candle.open + range * 0.15;

      if (sweptBSL || tappedEma) liquiditySwept = true;
      if (strongRej) rejectionConfirmed = true;

      if ((sweptBSL || tappedEma) && strongRej && !activeSignal && sessionValid && atrValid) {
        const atrBuffer = Math.max(0.5, roundPrice(atr14_5m * 0.25));
        const stopLoss = roundPrice(candle.high + atrBuffer);
        const entryPrice = roundPrice(currentPrice);
        const sizing = calculateXauusdPosition({
          accountBalance: currentEquity,
          riskPercent: rules.riskPercent,
          direction: 'SELL',
          entryPrice,
          stopLoss,
          targetRR1: rules.targetRR1,
          targetRR2: rules.targetRR2,
        });
        activeSignal = {
          id: `sig-sell-5m-${candle.time}`,
          timestamp: candle.time,
          direction: 'SELL',
          timeframe: '5m',
          entryPrice,
          stopLoss,
          takeProfit1: sizing.takeProfit1,
          takeProfit2: sizing.takeProfit2,
          riskPercent: rules.riskPercent,
          riskUsd: sizing.riskUsd,
          reward1Usd: sizing.reward1Usd,
          reward2Usd: sizing.reward2Usd,
          lotSize: sizing.lotSize,
          slDistanceDollars: sizing.slDistanceDollars,
          sweptLevelPrice: sweptBSL ? swingHigh : roundPrice(ema20_5m),
          sweptLevelType: 'BSL',
          wickRejectionRatio: Math.round(upperWickRatio * 100),
          atr14: atr14_15m,
          session,
          confluenceTags: [
            '15m Bias Aligned',
            'VWAP Confluent',
            sweptBSL ? '5m BSL Swept' : '5m EMA Zone Tap',
            isLive ? 'Live 5m Wick' : '5m Close Confirmed',
          ],
          reason: sweptBSL
            ? `15m Bearish Bias + 5m BSL sweep (${swingHigh.toFixed(2)}) with ${Math.round(upperWickRatio * 100)}% upper wick.`
            : `15m Bearish Bias + 5m EMA zone tap & ${Math.round(upperWickRatio * 100)}% rejection wick.`,
          isLiveWickTrigger: isLive,
        };
      }
    }
  }

  if (!activeSignal && sessionValid && atrValid && (isBullishBias || isBearishBias)) {
    const approachThreshold = Math.max(1.5, roundPrice(atr14_15m * 0.75));
    const windowBucket = Math.floor(active5m.time / 300) * 300;
    if (isBullishBias) {
      const zoneTarget = Math.max(swingLow ?? currentPrice - 5, ema20_5m);
      const dist = roundPrice(currentPrice - zoneTarget);
      if (dist > 0.1 && dist <= approachThreshold) {
        approachingAlert = {
          id: `pre-buy-${windowBucket}`,
          timestamp: active5m.time,
          direction: 'BUY',
          currentPrice: roundPrice(currentPrice),
          targetZonePrice: roundPrice(zoneTarget),
          distanceDollars: dist,
          etaMinutes: '1-5 min',
          reason: `15m Bullish Bias — price is $${dist.toFixed(2)} above 5m BUY entry zone (${zoneTarget.toFixed(2)}).`,
        };
      }
    } else if (isBearishBias) {
      const zoneTarget = Math.min(swingHigh ?? currentPrice + 5, ema20_5m);
      const dist = roundPrice(zoneTarget - currentPrice);
      if (dist > 0.1 && dist <= approachThreshold) {
        approachingAlert = {
          id: `pre-sell-${windowBucket}`,
          timestamp: active5m.time,
          direction: 'SELL',
          currentPrice: roundPrice(currentPrice),
          targetZonePrice: roundPrice(zoneTarget),
          distanceDollars: dist,
          etaMinutes: '1-5 min',
          reason: `15m Bearish Bias — price is $${dist.toFixed(2)} below 5m SELL entry zone (${zoneTarget.toFixed(2)}).`,
        };
      }
    }
  }

  return {
    bias,
    session,
    isHighVolumeSession,
    atrWithinBounds,
    currentPrice: roundPrice(currentPrice),
    ema20Current: roundPrice(ema20_15m),
    ema50Current: roundPrice(ema50_15m),
    vwapCurrent: roundPrice(vwap_15m),
    atr14: atr14_15m,
    activeSignal,
    approachingAlert,
    checklist: {
      trendAligned:
        (isBullishBias && ema20_15m > ema50_15m) ||
        (isBearishBias && ema20_15m < ema50_15m),
      vwapAligned:
        (isBullishBias && currentPrice > vwap_15m) ||
        (isBearishBias && currentPrice < vwap_15m),
      emaSlopeAligned:
        (isBullishBias && ema20Slope > 0) || (isBearishBias && ema20Slope < 0),
      liquiditySwept,
      rejectionConfirmed,
      sessionValid,
      atrValid,
    },
  };
}
