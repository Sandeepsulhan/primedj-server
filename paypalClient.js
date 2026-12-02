const axios = require('axios');

const PAYPAL_API = process.env.PAYPAL_MODE === 'live'
  ? 'https://api-m.paypal.com'
  : 'https://api-m.sandbox.paypal.com';

// Partner BN code (PayPal-Partner-Attribution-ID), required on create-order calls.
const BN_CODE = process.env.PAYPAL_BN_CODE || 'DESIBYNATUREINC_SP_PPCP';

// Reuse access tokens until they expire (required by the PayPal integration checklist).
let cachedToken = null;
let cachedTokenExpiresAt = 0;

async function getAccessToken() {
  if (cachedToken && Date.now() < cachedTokenExpiresAt) return cachedToken;

  const response = await axios({
    method: 'post',
    url: `${PAYPAL_API}/v1/oauth2/token`,
    auth: {
      username: process.env.PAYPAL_CLIENT_ID,
      password: process.env.PAYPAL_CLIENT_SECRET,
    },
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    data: 'grant_type=client_credentials',
  });

  cachedToken = response.data.access_token;
  // Refresh 60 seconds before real expiry.
  cachedTokenExpiresAt = Date.now() + Math.max((response.data.expires_in - 60), 30) * 1000;
  return cachedToken;
}

// Unsecured JWT that tells PayPal which seller we are acting for. No API call needed.
function b64url(obj) {
  return Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)).toString('base64url');
}
function authAssertion(sellerPayerId) {
  return `${b64url({ alg: 'none' })}.${b64url({ iss: process.env.PAYPAL_CLIENT_ID, payer_id: sellerPayerId })}.`;
}

module.exports = { PAYPAL_API, BN_CODE, getAccessToken, authAssertion };
