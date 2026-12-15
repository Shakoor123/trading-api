import http from 'node:http';
import {
  createDatabase,
  deleteEntry,
  getApiUsage,
  getRules,
  listDevices,
  listEntries,
  registerDevice,
  toggleEntryTaken,
  updateRules,
  upsertEntry,
} from './db.mjs';
import { aggregateCandles } from './strategyCore.mjs';
import { TwelveDataWorker } from './twelveDataWorker.mjs';

const PORT = Number(process.env.PORT || 4000);
const TWELVE_DATA_API_KEY =
  process.env.TWELVE_DATA_API_KEY || '8fb890fa535c467caa98bd1b391cb0fa';

const STEP_MAP = {
  '5m': 300,
  '15m': 900,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
};

const db = createDatabase();
const worker = new TwelveDataWorker(db, TWELVE_DATA_API_KEY);

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    return sendJson(res, 204, {});
  }

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        feedMode: worker.feedMode,
        candles5mCount: (worker.candlesByPair['XAU/USD'] || []).length,
        pairs: Object.keys(worker.candlesByPair),
        devicesCount: listDevices(db).length,
        apiUsage: getApiUsage(db),
      });
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      const tf = url.searchParams.get('timeframe') || '5m';
      const pair = url.searchParams.get('pair') || 'XAU/USD';
      const step = STEP_MAP[tf] ?? 300;
      const base5m = worker.candlesByPair[pair] || [];
      const candles = step === 300 ? base5m : aggregateCandles(base5m, step);

      return sendJson(res, 200, {
        pair,
        timeframe: tf,
        candles5m: base5m,
        candles,
        evaluation: worker.evalByPair[pair] || null,
        evaluations: worker.evalByPair,
        latestAlert: worker.latestAlert,
        rules: getRules(db),
        apiUsage: getApiUsage(db),
        feedMode: worker.feedMode,
      });
    }

    if (req.method === 'GET' && pathname === '/api/rules') {
      return sendJson(res, 200, getRules(db));
    }

    if (req.method === 'PUT' && pathname === '/api/rules') {
      const body = await readBody(req);
      const updated = updateRules(db, body);
      worker.runAllAnalysis(false);
      return sendJson(res, 200, updated);
    }

    if (req.method === 'GET' && pathname === '/api/entries') {
      return sendJson(res, 200, listEntries(db));
    }

    if (req.method === 'POST' && pathname === '/api/entries') {
      const body = await readBody(req);
      if (!body.id || !body.direction) {
        return sendJson(res, 400, { error: 'Missing required entry fields' });
      }
      upsertEntry(db, body);
      return sendJson(res, 201, { ok: true, id: body.id });
    }

    if (req.method === 'PATCH' && pathname.startsWith('/api/entries/') && pathname.endsWith('/taken')) {
      const id = decodeURIComponent(pathname.slice('/api/entries/'.length, -'/taken'.length));
      const nextTaken = toggleEntryTaken(db, id);
      if (nextTaken === null) {
        return sendJson(res, 404, { error: 'Entry not found' });
      }
      return sendJson(res, 200, { id, taken: nextTaken });
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/entries/')) {
      const id = decodeURIComponent(pathname.slice('/api/entries/'.length));
      deleteEntry(db, id);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/devices/register') {
      const body = await readBody(req);
      if (!body.token) {
        return sendJson(res, 400, { error: 'Missing token' });
      }
      registerDevice(db, body.token, body.platform || 'android');
      return sendJson(res, 200, { ok: true, devices: listDevices(db).length });
    }

    if (req.method === 'POST' && pathname === '/api/test-notification') {
      const body = await readBody(req);
      const delaySec = Math.max(0, Math.min(120, Number(body.delaySeconds ?? 0)));
      const dispatch = () =>
        worker.sendExpoPush(
          '🔔 XAUUSD Server 24/7 Alert Test',
          'Your Node.js TwelveData server reached your phone even with the app closed!',
          { type: 'SERVER_TEST' }
        );

      if (delaySec > 0) {
        setTimeout(dispatch, delaySec * 1000);
        return sendJson(res, 200, { ok: true, scheduledInSeconds: delaySec });
      }
      const result = await dispatch();
      return sendJson(res, 200, { ok: true, ...result });
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    return sendJson(res, 500, { error: err?.message ?? 'Internal Server Error' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[Server] XAUUSD 24/7 Analyzer listening on http://0.0.0.0:${PORT}`);
  worker.start();
});
