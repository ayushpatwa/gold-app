// api/rates.js - Real-time Bullion API Endpoint for Vercel
// Supports Angel One SmartAPI (Live MCX) with fallback to Metals.dev

import crypto from 'crypto';
import fs from 'fs';
import { fetchAngelOneCommodities } from './angelone.js';

const METALS_DEV_API_KEY = process.env.METALS_DEV_API_KEY || 'RTRSCDVC6TWMUUWHFTVQ955WHFTVQ';
const TMP_OFFSETS_FILE = '/tmp/rsj-admin-offsets.json';
const TMP_CUSTOMERS_FILE = '/tmp/rsj-customers.json';
let memoryCustomers = [];

let adminOffsets = {
  goldOffset: Number(process.env.ADMIN_GOLD_OFFSET || 0),
  silverOffset: Number(process.env.ADMIN_SILVER_OFFSET || 0),
  gold22ctOffset: Number(process.env.ADMIN_GOLD22CT_OFFSET || 0),
  gold20ctOffset: Number(process.env.ADMIN_GOLD20CT_OFFSET || 0)
};

function getAdminSecret() {
  return process.env.ADMIN_SECRET || process.env.ANGEL_API_KEY || 'rcj-gold-admin-secret';
}

function hashPassword(password) {
  return crypto.createHmac('sha256', getAdminSecret()).update(String(password)).digest('hex');
}

function createAuthToken(user, role = 'customer', name = '') {
  const payload = Buffer.from(
    JSON.stringify({ user, role, name, exp: Date.now() + 24 * 60 * 60 * 1000 })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', getAdminSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyAuthToken(authHeader) {
  const token = String(authHeader || '').replace(/^Bearer\s+/i, '').trim();
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expectedSig = crypto.createHmac('sha256', getAdminSecret()).update(payload).digest('base64url');
  if (sig !== expectedSig) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function loadCustomers() {
  const kvUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const kvToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (kvUrl && kvToken) {
    try {
      const r = await fetch(`${kvUrl}/get/rsj_customers`, {
        headers: { Authorization: `Bearer ${kvToken}` }
      });
      if (r.ok) {
        const j = await r.json();
        if (j?.result) {
          const parsed = typeof j.result === 'string' ? JSON.parse(j.result) : j.result;
          if (Array.isArray(parsed)) {
            memoryCustomers = parsed;
            return memoryCustomers;
          }
        }
      }
    } catch {}
  }
  try {
    if (fs.existsSync(TMP_CUSTOMERS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(TMP_CUSTOMERS_FILE, 'utf8'));
      if (Array.isArray(parsed)) memoryCustomers = parsed;
    }
  } catch {}
  return memoryCustomers;
}

async function upstashSet(key, valueObj) {
  const kvUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const kvToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!kvUrl || !kvToken) return false;
  try {
    const r = await fetch(kvUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${kvToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(['SET', key, JSON.stringify(valueObj)])
    });
    return r.ok;
  } catch {
    return false;
  }
}

async function upstashGet(key) {
  const kvUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const kvToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!kvUrl || !kvToken) return null;
  try {
    const r = await fetch(kvUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${kvToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(['GET', key])
    });
    if (!r.ok) return null;
    const j = await r.json();
    if (!j?.result) return null;
    return typeof j.result === 'string' ? JSON.parse(j.result) : j.result;
  } catch {
    return null;
  }
}

async function saveCustomers(list) {
  memoryCustomers = list;
  try {
    fs.writeFileSync(TMP_CUSTOMERS_FILE, JSON.stringify(list), 'utf8');
  } catch {}
  await upstashSet('rsj_customers', list);
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    try { return JSON.parse(req.body); } catch { return {}; }
  }
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

async function loadAdminOffsets() {
  const kvUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const kvToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (kvUrl && kvToken) {
    try {
      const r = await fetch(`${kvUrl}/get/rsj_admin_offsets`, {
        headers: { Authorization: `Bearer ${kvToken}` }
      });
      if (r.ok) {
        const j = await r.json();
        if (j?.result) {
          const parsed = typeof j.result === 'string' ? JSON.parse(j.result) : j.result;
          adminOffsets = {
            goldOffset: Number(parsed.goldOffset || 0),
            silverOffset: Number(parsed.silverOffset || 0),
            gold22ctOffset: Number(parsed.gold22ctOffset || 0),
            gold20ctOffset: Number(parsed.gold20ctOffset || 0)
          };
          return adminOffsets;
        }
      }
    } catch {}
  }

  try {
    if (fs.existsSync(TMP_OFFSETS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(TMP_OFFSETS_FILE, 'utf8'));
      adminOffsets = {
        goldOffset: Number(parsed.goldOffset || 0),
        silverOffset: Number(parsed.silverOffset || 0),
        gold22ctOffset: Number(parsed.gold22ctOffset || 0),
        gold20ctOffset: Number(parsed.gold20ctOffset || 0)
      };
    }
  } catch {}

  return adminOffsets;
}

async function saveAdminOffsets(nextOffsets) {
  adminOffsets = {
    goldOffset: Math.round(Number(nextOffsets.goldOffset || 0)),
    silverOffset: Math.round(Number(nextOffsets.silverOffset || 0)),
    gold22ctOffset: Math.round(Number(nextOffsets.gold22ctOffset || 0)),
    gold20ctOffset: Math.round(Number(nextOffsets.gold20ctOffset || 0))
  };

  try {
    fs.writeFileSync(TMP_OFFSETS_FILE, JSON.stringify(adminOffsets), 'utf8');
  } catch {}

  await upstashSet('rsj_admin_offsets', adminOffsets);

  // Clear rate cache so next poll reflects new amounts immediately
  cachedRateResponse = null;
  lastFetchTimestamp = 0;
  return adminOffsets;
}

// In-memory cache to conserve API requests and provide sub-second responses
let cachedRateResponse = null;
let lastFetchTimestamp = 0;
const CACHE_DURATION_MS = 2 * 1000; // 2 seconds cache

async function fetchYahooPrice(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0',
      'Accept': 'application/json'
    }
  });
  if (!res.ok) throw new Error(`Yahoo ${symbol} HTTP ${res.status}`);
  const data = await res.json();
  const price = data?.chart?.result?.[0]?.meta?.regularMarketPrice;
  if (!price || Number.isNaN(Number(price))) {
    throw new Error(`Invalid Yahoo price for ${symbol}`);
  }
  return Number(price);
}

async function fetchSwissquoteSpot(pair) {
  const url = `https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/${pair}`;
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Swissquote ${pair} HTTP ${res.status}`);
  const data = await res.json();
  const profile = data?.[0]?.spreadProfilePrices?.[0];
  if (!profile || !profile.bid || !profile.ask) {
    throw new Error(`Invalid Swissquote data for ${pair}`);
  }
  return { bid: Number(profile.bid), ask: Number(profile.ask) };
}

async function fetchGoldApiSpot(symbol) {
  const res = await fetch(`https://api.gold-api.com/price/${symbol}`, {
    headers: { Accept: 'application/json' }
  });
  if (!res.ok) throw new Error(`gold-api ${symbol} HTTP ${res.status}`);
  const data = await res.json();
  if (!data?.price) throw new Error(`Invalid gold-api price for ${symbol}`);
  return Number(data.price);
}

async function fetchGlobalUsdRates(fallbackGoldInr, fallbackSilverInr) {
  const [sqGoldRes, sqSilverRes, inrRes] = await Promise.allSettled([
    fetchSwissquoteSpot('XAU/USD'),
    fetchSwissquoteSpot('XAG/USD'),
    fetchYahooPrice('INR=X')
  ]);

  let usdInr = inrRes.status === 'fulfilled' ? inrRes.value : null;
  if (!usdInr) {
    try {
      const erRes = await fetch('https://open.er-api.com/v6/latest/USD');
      if (erRes.ok) {
        const erData = await erRes.json();
        if (erData?.rates?.INR) usdInr = Number(erData.rates.INR);
      }
    } catch {}
  }
  usdInr = usdInr || 92.3;

  let goldBid;
  let goldAsk;
  if (sqGoldRes.status === 'fulfilled') {
    goldBid = sqGoldRes.value.bid;
    goldAsk = sqGoldRes.value.ask;
  } else {
    try {
      const p = await fetchGoldApiSpot('XAU');
      goldBid = p;
      goldAsk = p + 0.35;
    } catch {
      const calc = ((fallbackGoldInr / 10) * 31.1034768) / usdInr;
      goldBid = calc;
      goldAsk = calc + 0.35;
    }
  }

  let silverBid;
  let silverAsk;
  if (sqSilverRes.status === 'fulfilled') {
    silverBid = sqSilverRes.value.bid;
    silverAsk = sqSilverRes.value.ask;
  } else {
    try {
      const p = await fetchGoldApiSpot('XAG');
      silverBid = p;
      silverAsk = p + 0.03;
    } catch {
      const calc = ((fallbackSilverInr / 1000) * 31.1034768) / usdInr;
      silverBid = calc;
      silverAsk = calc + 0.03;
    }
  }

  return {
    goldBid: Number(goldBid.toFixed(2)),
    goldAsk: Number(goldAsk.toFixed(2)),
    silverBid: Number(silverBid.toFixed(2)),
    silverAsk: Number(silverAsk.toFixed(2)),
    goldUsd: Number(goldBid.toFixed(2)),
    silverUsd: Number(silverBid.toFixed(2)),
    usdInr: Number(usdInr.toFixed(2))
  };
}

export default async function handler(req, res) {
  // CORS & Cache-Control headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // --- Account & Admin Portal API (POST /api/rates) ---
  if (req.method === 'POST') {
    const body = await readJsonBody(req);
    const action = body?.action;

    if (action === 'signup') {
      const name = String(body.name || '').trim();
      const phone = String(body.phone || '').trim();
      const identifier = String(body.username || body.email || phone || '').trim().toLowerCase();
      const password = String(body.password || '');

      if (!name || !identifier || password.length < 4) {
        return res.status(400).json({
          success: false,
          error: 'Please enter your name, email/phone, and a password (min 4 characters).'
        });
      }

      const expectedAdminUser = (process.env.ADMIN_USERNAME || 'admin').toLowerCase();
      if (identifier === expectedAdminUser) {
        return res.status(400).json({ success: false, error: 'This username is reserved.' });
      }

      const customers = await loadCustomers();
      if (customers.some((c) => c.identifier === identifier || (phone && c.phone === phone))) {
        return res.status(409).json({
          success: false,
          error: 'An account with this email or phone already exists. Please sign in.'
        });
      }

      const newCustomer = {
        id: crypto.randomUUID(),
        name,
        phone,
        identifier,
        passwordHash: hashPassword(password),
        createdAt: new Date().toISOString()
      };
      customers.push(newCustomer);
      await saveCustomers(customers);

      return res.status(200).json({
        success: true,
        role: 'customer',
        user: { name: newCustomer.name, phone: newCustomer.phone, identifier: newCustomer.identifier },
        token: createAuthToken(newCustomer.identifier, 'customer', newCustomer.name)
      });
    }

    if (action === 'login') {
      const identifier = String(body.username || '').trim();
      const password = String(body.password || '');
      const expectedUser = process.env.ADMIN_USERNAME || 'admin';
      const expectedPass = process.env.ADMIN_PASSWORD || 'rcj@2026';

      if (identifier === expectedUser && password === expectedPass) {
        const currentOffsets = await loadAdminOffsets();
        return res.status(200).json({
          success: true,
          role: 'admin',
          user: { name: 'Store Admin', identifier: expectedUser },
          token: createAuthToken(expectedUser, 'admin', 'Store Admin'),
          offsets: currentOffsets
        });
      }

      const customers = await loadCustomers();
      const normId = identifier.toLowerCase();
      const customer = customers.find(
        (c) => (c.identifier === normId || c.phone === identifier) && c.passwordHash === hashPassword(password)
      );
      if (customer) {
        return res.status(200).json({
          success: true,
          role: 'customer',
          user: { name: customer.name, phone: customer.phone, identifier: customer.identifier },
          token: createAuthToken(customer.identifier, 'customer', customer.name)
        });
      }

      return res.status(401).json({ success: false, error: 'Invalid username/email or password' });
    }

    const session = verifyAuthToken(req.headers?.authorization);
    if (!session || session.role !== 'admin') {
      return res.status(401).json({ success: false, error: 'Admin authorization required.' });
    }

    if (action === 'saveOffsets') {
      const saved = await saveAdminOffsets(body.offsets || {});
      return res.status(200).json({ success: true, offsets: saved });
    }

    if (action === 'resetOffsets') {
      const saved = await saveAdminOffsets({ goldOffset: 0, silverOffset: 0, gold22ctOffset: 0, gold20ctOffset: 0 });
      return res.status(200).json({ success: true, offsets: saved });
    }

    return res.status(400).json({ success: false, error: 'Unknown action' });
  }

  // Authenticated admin status check
  if (req.url && req.url.includes('mode=admin')) {
    const session = verifyAuthToken(req.headers?.authorization);
    if (!session || session.role !== 'admin') {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    const currentOffsets = await loadAdminOffsets();
    return res.status(200).json({ success: true, user: session.user, offsets: currentOffsets });
  }

  const now = Date.now();
  const offsets = await loadAdminOffsets();

  // Return cached data if fresh (saves API quota)
  if (cachedRateResponse && now - lastFetchTimestamp < CACHE_DURATION_MS) {
    return res.status(200).json({
      ...cachedRateResponse,
      cached: true,
      timeRemainingSec: Math.round((CACHE_DURATION_MS - (now - lastFetchTimestamp)) / 1000)
    });
  }

  // --- 1. Try Angel One SmartAPI (Primary if configured) ---
  const hasAngelConfig =
    Boolean(process.env.ANGEL_API_KEY) &&
    Boolean(process.env.ANGEL_CLIENT_CODE) &&
    Boolean(process.env.ANGEL_MPIN) &&
    Boolean(process.env.ANGEL_TOTP_SECRET);

  let angelError = null;
  if (hasAngelConfig) {
    try {
      const angelPromise = Promise.race([
        fetchAngelOneCommodities(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Angel One timeout (4s)')), 4000))
      ]);
      const [{ gold, silver }, globalUsd] = await Promise.all([
        angelPromise,
        fetchGlobalUsdRates(125344, 150138)
      ]);

      if (gold && silver && gold.ltp && silver.ltp) {
        // MCX Gold is priced per 10 grams + admin added amount
        const baseGold = Math.round(Number(gold.ltp));
        const finalGold999 = baseGold + offsets.goldOffset;
        // MCX Silver is priced per 1 kilogram + admin added amount
        const baseSilver = Math.round(Number(silver.ltp));
        const finalSilverBank = baseSilver + offsets.silverOffset;
        // Gold 22ct: 92% of 24ct Gold + admin added amount
        const finalGold22ct = Math.round(finalGold999 * 0.92) + offsets.gold22ctOffset;
        // Gold 20ct: 85% of 24ct Gold + admin added amount
        const finalGold20ct = Math.round(finalGold999 * 0.85) + offsets.gold20ctOffset;

        // Daily net change vs previous close (from Angel One FULL quote)
        const goldNetChange =
          gold.netChange !== undefined && gold.netChange !== null
            ? Math.round(Number(gold.netChange))
            : gold.close
              ? Math.round(baseGold - Number(gold.close))
              : 0;
        const silverNetChange =
          silver.netChange !== undefined && silver.netChange !== null
            ? Math.round(Number(silver.netChange))
            : silver.close
              ? Math.round(baseSilver - Number(silver.close))
              : 0;
        const gold22ctNetChange = Math.round(goldNetChange * 0.92);
        const gold20ctNetChange = Math.round(goldNetChange * 0.85);

        // Depth-based or standard bid/ask spreads
        const goldBestBid = gold.depth?.buy?.[0]?.price || finalGold999 - 52;
        const goldBestAsk = gold.depth?.sell?.[0]?.price || finalGold999 + 52;
        const silverBestBid = silver.depth?.buy?.[0]?.price || finalSilverBank - 80;
        const silverBestAsk = silver.depth?.sell?.[0]?.price || finalSilverBank + 80;

        const spreads = [
          {
            source: 'Gold ($)',
            bid: globalUsd.goldBid.toFixed(2),
            ask: globalUsd.goldAsk.toFixed(2),
            bidStatus: 'soft-red',
            askStatus: 'soft-red'
          },
          {
            source: 'Silver ($)',
            bid: globalUsd.silverBid.toFixed(2),
            ask: globalUsd.silverAsk.toFixed(2),
            bidStatus: 'soft-red',
            askStatus: 'soft-red'
          },
          {
            source: 'Gold',
            bid: Math.round(goldBestBid),
            ask: Math.round(goldBestAsk),
            bidStatus: 'soft-green',
            askStatus: 'soft-red'
          },
          {
            source: 'Silver',
            bid: Math.round(silverBestBid),
            ask: Math.round(silverBestAsk),
            bidStatus: 'soft-red',
            askStatus: 'soft-green'
          },
          {
            source: 'INR',
            bid: (globalUsd.usdInr - 0.04).toFixed(2),
            ask: (globalUsd.usdInr + 0.04).toFixed(2),
            isCurrency: true
          }
        ];

        const responsePayload = {
          success: true,
          provider: 'Angel One SmartAPI (MCX Live Exchange)',
          timestamp: new Date().toISOString(),
          formattedTime: new Date().toLocaleTimeString('en-IN', {
            timeZone: 'Asia/Kolkata',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
          }),
          market: {
            mcxGoldSymbol: gold.tradingSymbol || 'GOLD',
            mcxSilverSymbol: silver.tradingSymbol || 'SILVER',
            mcxGoldLtp: finalGold999,
            mcxSilverLtp: finalSilverBank,
            goldUsd: globalUsd.goldUsd,
            silverUsd: globalUsd.silverUsd,
            usdInr: globalUsd.usdInr
          },
          rates: {
            gold999: finalGold999,
            silverBank: finalSilverBank,
            gold22ct: finalGold22ct,
            gold20ct: finalGold20ct,
            kasganjMohar: finalGold22ct,
            silverCoin10g: finalGold20ct
          },
          changes: {
            gold999: goldNetChange,
            silverBank: silverNetChange,
            gold22ct: gold22ctNetChange,
            gold20ct: gold20ctNetChange
          },
          baseRates: {
            gold999: baseGold,
            silverBank: baseSilver
          },
          adminOffsets: offsets,
          spreads
        };

        cachedRateResponse = responsePayload;
        lastFetchTimestamp = now;
        // Persist latest real MCX close in Upstash Redis (at most once per 5 min)
        if (!globalThis.__lastMcxKvWrite || now - globalThis.__lastMcxKvWrite > 5 * 60 * 1000) {
          globalThis.__lastMcxKvWrite = now;
          upstashSet('rsj_last_mcx_rates', {
            gold: baseGold,
            silver: baseSilver,
            goldSymbol: gold.tradingSymbol || 'GOLD05FEB27FUT',
            silverSymbol: silver.tradingSymbol || 'SILVER05MAR27FUT',
            updatedAt: responsePayload.timestamp
          });
        }

        return res.status(200).json({
          ...responsePayload,
          cached: false
        });
      }
    } catch (err) {
      angelError = err.message;
      console.warn('Angel One fetch failed, falling back to Metals.dev:', err.message);
    }
  }

  // --- 2. Fallback: Live Spot USD + Last Verified MCX Close (never return 500) ---
  if (cachedRateResponse) {
    return res.status(200).json({
      ...cachedRateResponse,
      stale: true,
      angelError
    });
  }

  try {
    const savedLastMcx = await upstashGet('rsj_last_mcx_rates');
    const LAST_MCX_GOLD = Number(savedLastMcx?.gold || 125344);
    const LAST_MCX_SILVER = Number(savedLastMcx?.silver || 150138);
    const globalUsd = await fetchGlobalUsdRates(LAST_MCX_GOLD, LAST_MCX_SILVER);

    const finalGold999 = LAST_MCX_GOLD + offsets.goldOffset;
    const finalSilverBank = LAST_MCX_SILVER + offsets.silverOffset;
    const finalGold22ct = Math.round(finalGold999 * 0.92) + offsets.gold22ctOffset;
    const finalGold20ct = Math.round(finalGold999 * 0.85) + offsets.gold20ctOffset;

    const spreads = [
      {
        source: 'Gold ($)',
        bid: globalUsd.goldBid.toFixed(2),
        ask: globalUsd.goldAsk.toFixed(2),
        bidStatus: 'soft-red',
        askStatus: 'soft-red'
      },
      {
        source: 'Silver ($)',
        bid: globalUsd.silverBid.toFixed(2),
        ask: globalUsd.silverAsk.toFixed(2),
        bidStatus: 'soft-red',
        askStatus: 'soft-red'
      },
      {
        source: 'Gold',
        bid: Math.round(finalGold999 - 20),
        ask: Math.round(finalGold999 + 20),
        bidStatus: 'soft-green',
        askStatus: 'soft-red'
      },
      {
        source: 'Silver',
        bid: Math.round(finalSilverBank - 30),
        ask: Math.round(finalSilverBank + 30),
        bidStatus: 'soft-red',
        askStatus: 'soft-green'
      },
      {
        source: 'INR',
        bid: (globalUsd.usdInr - 0.04).toFixed(2),
        ask: (globalUsd.usdInr + 0.04).toFixed(2),
        isCurrency: true
      }
    ];

    const fallbackPayload = {
      success: true,
      provider: 'MCX Last Close + Live Spot USD',
      angelError,
      timestamp: new Date().toISOString(),
      formattedTime: new Date().toLocaleTimeString('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      }),
      market: {
        mcxGoldSymbol: 'GOLD05FEB27FUT',
        mcxSilverSymbol: 'SILVER05MAR27FUT',
        mcxGoldLtp: finalGold999,
        mcxSilverLtp: finalSilverBank,
        goldUsd: globalUsd.goldUsd,
        silverUsd: globalUsd.silverUsd,
        usdInr: globalUsd.usdInr
      },
      rates: {
        gold999: finalGold999,
        silverBank: finalSilverBank,
        gold22ct: finalGold22ct,
        gold20ct: finalGold20ct,
        kasganjMohar: finalGold22ct,
        silverCoin10g: finalGold20ct
      },
      baseRates: {
        gold999: LAST_MCX_GOLD,
        silverBank: LAST_MCX_SILVER
      },
      adminOffsets: offsets,
      spreads
    };

    cachedRateResponse = fallbackPayload;
    lastFetchTimestamp = now;

    return res.status(200).json({
      ...fallbackPayload,
      cached: false
    });
  } catch (error) {
    console.error('Rates API fallback error:', error.message);
    return res.status(500).json({ success: false, error: error.message, angelError });
  }
}
