// Sandbox-only logging of every PayPal API call (for PayPal's integration checklist).
// One log line per call: [PP-API] {method, url, requestHeaders, requestBody, status, responseHeaders, responseBody}
// Secrets (Authorization, client credentials, access tokens) are redacted.
const axios = require('axios');

if (process.env.PAYPAL_MODE !== 'live') {
  const KEEP_REQ = ['content-type', 'paypal-request-id', 'paypal-partner-attribution-id', 'paypal-auth-assertion', 'prefer'];
  const REDACT_KEYS = ['access_token', 'client_secret', 'id_token', 'refresh_token', 'password'];

  const redact = (v) => {
    if (Array.isArray(v)) return v.map(redact);
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, val] of Object.entries(v)) o[k] = REDACT_KEYS.includes(k) ? '[REDACTED]' : redact(val);
      return o;
    }
    return v;
  };

  const pickHeaders = (h = {}, only) => {
    const out = {};
    for (const [k, v] of Object.entries(h)) {
      const lk = k.toLowerCase();
      if (lk === 'authorization') out[k] = String(v).split(' ')[0] + ' [REDACTED]';
      else if (!only || only.includes(lk)) out[k] = v;
    }
    return out;
  };

  const parse = (d) => {
    if (typeof d !== 'string') return d;
    try { return JSON.parse(d); } catch { return d.includes('client_secret') ? '[REDACTED]' : d.slice(0, 500); }
  };

  const emit = (config, res) => {
    const isToken = /\/v1\/oauth2\/token/.test(config.url || '');
    const entry = {
      time: new Date().toISOString(),
      method: (config.method || '').toUpperCase(),
      url: config.url,
      requestHeaders: pickHeaders(config.headers && config.headers.toJSON ? config.headers.toJSON() : config.headers, KEEP_REQ),
      requestBody: isToken ? '[grant_type=client_credentials]' : redact(parse(config.data)),
      status: res.status,
      responseHeaders: pickHeaders(res.headers && res.headers.toJSON ? res.headers.toJSON() : res.headers, ['paypal-debug-id']),
      responseBody: redact(res.data),
    };
    console.log('[PP-API] ' + JSON.stringify(entry));
  };

  axios.interceptors.response.use(
    (res) => { emit(res.config, res); return res; },
    (err) => { if (err.response) emit(err.config, err.response); return Promise.reject(err); }
  );
}
