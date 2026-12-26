// api/angelone.js - Angel One SmartAPI Connector with Automated TOTP Login
import crypto from 'crypto';
import https from 'https';

// Pure JavaScript RFC 6238 TOTP Generator (Zero external dependencies)
function base32Decode(base32) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  const clean = (base32 || '').replace(/=+$/, '').toUpperCase().replace(/\s+/g, '');
  for (let i = 0; i < clean.length; i++) {
    const val = alphabet.indexOf(clean.charAt(i));
    if (val === -1) continue;
    bits += val.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.substring(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

export function generateTOTP(secret, step = 30) {
  if (!secret) return '';
  const key = base32Decode(secret);
  const epoch = Math.floor(Date.now() / 1000);
  const time = Math.floor(epoch / step);
  const timeBytes = Buffer.alloc(8);
  timeBytes.writeBigUInt64BE(BigInt(time), 0);

  const hmac = crypto.createHmac('sha1', key).update(timeBytes).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    (((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff)) %
    1000000;
  return code.toString().padStart(6, '0');
}

// In-memory session state
let sessionState = {
  jwtToken: null,
  refreshToken: null,
  feedToken: null,
  expiresAt: 0
};

// Fetch helper with full Fixie Proxy support (using https.request + HttpsProxyAgent)
async function smartApiFetch(urlStr, options = {}) {
  const fixieUrl = process.env.FIXIE_URL;

  // 1. If Fixie Proxy is configured (Production Vercel)
  if (fixieUrl && fixieUrl.trim() !== '') {
    const { HttpsProxyAgent } = await import('https-proxy-agent');
    const agent = new HttpsProxyAgent(fixieUrl.trim());

    return new Promise((resolve, reject) => {
      const parsedUrl = new URL(urlStr);
      const reqOptions = {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || 443,
        path: parsedUrl.pathname + parsedUrl.search,
        method: options.method || 'GET',
        headers: options.headers || {},
        agent: agent
      };

      const req = https.request(reqOptions, (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            json: async () => {
              try {
                return JSON.parse(data);
              } catch {
                return { status: false, message: data };
              }
            }
          });
        });
      });

      req.on('error', reject);
      if (options.body) {
        req.write(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
      }
      req.end();
    });
  }

  // 2. Direct connection (Localhost / Router IP)
  return await fetch(urlStr, options);
}

// 1. Generate Session / Login using TOTP
export async function loginAngelOne() {
  const apiKey = process.env.ANGEL_API_KEY;
  const clientCode = process.env.ANGEL_CLIENT_CODE;
  const mpin = process.env.ANGEL_MPIN;
  const totpSecret = process.env.ANGEL_TOTP_SECRET;

  if (!apiKey || !clientCode || !mpin || !totpSecret) {
    throw new Error('Missing Angel One credentials in environment variables');
  }

  const totp = generateTOTP(totpSecret);
  const clientIp = process.env.STATIC_IP || '139.5.1.214';

  const res = await smartApiFetch(
    'https://apiconnect.angelone.in/rest/auth/angelbroking/user/v1/loginByPassword',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-UserType': 'USER',
        'X-SourceID': 'WEB',
        'X-ClientLocalIP': '192.168.0.108',
        'X-ClientPublicIP': clientIp,
        'X-MACAddress': '00:1A:2B:3C:4D:5E',
        'X-PrivateKey': apiKey
      },
      body: JSON.stringify({
        clientcode: clientCode,
        password: mpin,
        totp: totp
      })
    }
  );

  const data = await res.json();
  if (!data.status || !data.data?.jwtToken) {
    throw new Error(data.message || 'Angel One login failed');
  }

  // Token valid for trading session (expires next morning)
  sessionState = {
    jwtToken: data.data.jwtToken,
    refreshToken: data.data.refreshToken,
    feedToken: data.data.feedToken,
    expiresAt: Date.now() + 18 * 60 * 60 * 1000 // 18 hours
  };

  return sessionState.jwtToken;
}

// 2. Ensure Valid Active Token
async function getAuthToken() {
  if (sessionState.jwtToken && Date.now() < sessionState.expiresAt) {
    return sessionState.jwtToken;
  }
  return await loginAngelOne();
}

// In-memory cache for active nearest-expiry MCX tokens (refreshed every 12 hours)
let activeTokensCache = {
  goldToken: null,
  silverToken: null,
  expiresAt: 0
};

const MONTHS = {
  JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
  JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11
};

function parseMcxExpiryUtcMs(expiryStr) {
  // Expected format: "04DEC2026"
  const m = String(expiryStr || '').trim().toUpperCase().match(/^(\d{2})([A-Z]{3})(\d{4})$/);
  if (!m) return NaN;
  const day = Number(m[1]);
  const month = MONTHS[m[2]];
  const year = Number(m[3]);
  if (month === undefined) return NaN;
  return Date.UTC(year, month, day);
}

function getTodayIstUtcMs() {
  // Current date in Asia/Kolkata (UTC+5:30) normalized to 00:00 UTC for date comparison
  const istNow = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  return Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate());
}

// Verified upcoming MCX FUTCOM schedule (avoids downloading 30MB ScripMaster on cold starts)
const KNOWN_GOLD_CONTRACTS = [
  { token: '559933', expiry: '05FEB2027' },
  { token: '569424', expiry: '05APR2027' },
  { token: '575691', expiry: '04JUN2027' },
  { token: '582365', expiry: '05AUG2027' }
];

const KNOWN_SILVER_CONTRACTS = [
  { token: '564619', expiry: '05MAR2027' },
  { token: '572772', expiry: '05MAY2027' },
  { token: '579304', expiry: '05JUL2027' },
  { token: '585027', expiry: '03SEP2027' }
];

function pickKnownNearest(list, todayMs) {
  const active = list
    .filter((item) => {
      const expMs = parseMcxExpiryUtcMs(item.expiry);
      return !Number.isNaN(expMs) && expMs >= todayMs;
    })
    .sort((a, b) => parseMcxExpiryUtcMs(a.expiry) - parseMcxExpiryUtcMs(b.expiry));
  return active[0]?.token || null;
}

/**
 * Resolves the nearest non-expired MCX Gold & Silver futures tokens.
 * Uses the built-in verified schedule first (instant), and only fetches
 * OpenAPIScripMaster.json if all built-in contracts have expired.
 */
export async function getActiveMcxTokens() {
  if (
    activeTokensCache.goldToken &&
    activeTokensCache.silverToken &&
    Date.now() < activeTokensCache.expiresAt
  ) {
    return activeTokensCache;
  }

  const todayMs = getTodayIstUtcMs();
  const knownGold = pickKnownNearest(KNOWN_GOLD_CONTRACTS, todayMs);
  const knownSilver = pickKnownNearest(KNOWN_SILVER_CONTRACTS, todayMs);

  if (knownGold && knownSilver) {
    activeTokensCache = {
      goldToken: knownGold,
      silverToken: knownSilver,
      expiresAt: Date.now() + 12 * 60 * 60 * 1000
    };
    return activeTokensCache;
  }

  const fallbackGold = knownGold || '559933';
  const fallbackSilver = knownSilver || '564619';

  try {
    const res = await fetch(
      'https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json',
      {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(6000)
      }
    );
    if (!res.ok) throw new Error(`ScripMaster HTTP ${res.status}`);

    const data = await res.json();

    const pickNearest = (name) => {
      const contracts = data
        .filter((item) => {
          if (item.exch_seg !== 'MCX' || item.instrumenttype !== 'FUTCOM' || item.name !== name) {
            return false;
          }
          const expMs = parseMcxExpiryUtcMs(item.expiry);
          return !Number.isNaN(expMs) && expMs >= todayMs;
        })
        .sort((a, b) => parseMcxExpiryUtcMs(a.expiry) - parseMcxExpiryUtcMs(b.expiry));
      return contracts[0]?.token ? String(contracts[0].token) : null;
    };

    const goldToken = pickNearest('GOLD') || fallbackGold;
    const silverToken = pickNearest('SILVER') || fallbackSilver;

    activeTokensCache = {
      goldToken,
      silverToken,
      expiresAt: Date.now() + 12 * 60 * 60 * 1000 // 12 hours
    };

    return activeTokensCache;
  } catch (err) {
    console.warn('Auto-rollover ScripMaster fetch failed, using fallback tokens:', err.message);
    return { goldToken: fallbackGold, silverToken: fallbackSilver };
  }
}

// 3. Fetch MCX Gold & Silver Quotes
export async function fetchAngelOneCommodities(goldToken, silverToken) {
  const apiKey = process.env.ANGEL_API_KEY;
  const token = await getAuthToken();
  const clientIp = process.env.STATIC_IP || '139.5.1.214';

  let resolvedTokens = null;
  if (!goldToken || !silverToken) {
    resolvedTokens =
      process.env.MCX_AUTO_ROLLOVER === 'false'
        ? {
            goldToken: String(process.env.MCX_GOLD_TOKEN || '559933'),
            silverToken: String(process.env.MCX_SILVER_TOKEN || '564619')
          }
        : await getActiveMcxTokens();
  }

  const gToken = String(goldToken || resolvedTokens.goldToken);
  const sToken = String(silverToken || resolvedTokens.silverToken);

  let res = await smartApiFetch('https://apiconnect.angelone.in/rest/secure/angelbroking/market/v1/quote/', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'X-UserType': 'USER',
      'X-SourceID': 'WEB',
      'X-ClientLocalIP': '192.168.0.108',
      'X-ClientPublicIP': clientIp,
      'X-MACAddress': '00:1A:2B:3C:4D:5E',
      'X-PrivateKey': apiKey,
      'Authorization': `Bearer ${token}`
    },
    body: JSON.stringify({
      mode: 'FULL',
      exchangeTokens: {
        MCX: [gToken, sToken]
      }
    })
  });

  // If token expired, re-login once and retry
  if (res.status === 401) {
    sessionState.jwtToken = null;
    const newToken = await loginAngelOne();
    res = await smartApiFetch('https://apiconnect.angelone.in/rest/secure/angelbroking/market/v1/quote/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-UserType': 'USER',
        'X-SourceID': 'WEB',
        'X-ClientLocalIP': '192.168.0.108',
        'X-ClientPublicIP': clientIp,
        'X-MACAddress': '00:1A:2B:3C:4D:5E',
        'X-PrivateKey': apiKey,
        'Authorization': `Bearer ${newToken}`
      },
      body: JSON.stringify({
        mode: 'FULL',
        exchangeTokens: {
          MCX: [gToken, sToken]
        }
      })
    });
  }

  const quoteData = await res.json();
  if (!quoteData.status || !quoteData.data?.fetched) {
    throw new Error(quoteData.message || 'Failed to fetch MCX quotes from Angel One');
  }

  const fetched = quoteData.data.fetched;
  const goldQuote = fetched.find((item) => String(item.symbolToken) === gToken) || fetched[0];
  const silverQuote = fetched.find((item) => String(item.symbolToken) === sToken) || fetched[1];

  return {
    gold: goldQuote,
    silver: silverQuote
  };
}
