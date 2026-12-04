const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');
const crypto = require('crypto');

const serviceAccount = JSON.parse(process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();
const SERVER_ENV = process.env.PAYPAL_MODE === 'live' ? 'live' : 'sandbox';
const app = express();
app.use(cors());
app.use(express.json());

// ─── GET DJ INFO (supports username OR doc ID) ────────────
app.get('/dj/:djId', async (req, res) => {
  try {
    const usernameQuery = await db.collection('users')
      .where('username', '==', req.params.djId)
      .limit(1)
      .get();

    let doc;
    if (!usernameQuery.empty) {
      doc = usernameQuery.docs[0];
    } else {
      doc = await db.collection('users').doc(req.params.djId).get();
      if (!doc.exists) return res.status(404).json({ error: 'DJ not found' });
    }

    const data = doc.data();
    res.set('Cache-Control', 'no-store');
    res.json({
      id: doc.id,
      name: data.name || data.displayName || 'DJ',
      username: data.username || null,
      photo: data.photoURL || null,
      isLive: data.isLive || false,
      minTip: data.minTip || 0,
      freeRequests: data.freeRequests || 2,
      paypalMerchantId: data.paypalMerchantId || null,
      // Partner mode: only offer PayPal checkout when the DJ's account is verified ready
      partnerMode: PARTNER_MODE,
      paypalReady: PARTNER_MODE ? !!data.paypalReadyToTransact : true,
      paypalClientId: PARTNER_MODE ? process.env.PAYPAL_CLIENT_ID : null,
      payLaterEnabled: data.payLaterEnabled !== false,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ─── PROMO CODES ──────────────────────────────────────────
// Firestore collection "promoCodes", doc ID = the code (uppercase).
// Fields: djId, active, label, usedCount, createdAt.
function normalizeCode(code) {
  return String(code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 40);
}

async function getValidPromo(code, djId) {
  const id = normalizeCode(code);
  if (!id || !djId) return null;
  const snap = await db.collection('promoCodes').doc(id).get();
  if (!snap.exists) return null;
  const p = snap.data();
  if (!p.active || p.djId !== djId) return null;
  return { id, ref: snap.ref, ...p };
}

// Light in-memory rate limit so codes can't be guessed in bulk
const promoAttempts = new Map();
function promoRateLimit(req, res, next) {
  const ip = (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim();
  const now = Date.now();
  const recent = (promoAttempts.get(ip) || []).filter(t => now - t < 60000);
  if (recent.length >= 15) return res.status(429).json({ error: 'Too many attempts. Try again in a minute.' });
  recent.push(now);
  promoAttempts.set(ip, recent);
  next();
}

function requireAdmin(req, res, next) {
  const key = process.env.ADMIN_KEY;
  if (!key || key.length < 16) return res.status(503).json({ error: 'Admin key not configured' });
  const given = Buffer.from(req.get('x-admin-key') || '');
  const expected = Buffer.from(key);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// Guest checks a code before sending a request
app.post('/api/promo/validate', promoRateLimit, async (req, res) => {
  try {
    const { code, djId } = req.body;
    const promo = await getValidPromo(code, djId);
    res.json({ valid: !!promo });
  } catch (error) {
    res.status(500).json({ error: 'Could not check code' });
  }
});

// Admin: create a code  { code, djId, label }
app.post('/api/admin/promo', requireAdmin, async (req, res) => {
  try {
    const id = normalizeCode(req.body.code);
    const { djId, label } = req.body;
    if (!id || !djId) return res.status(400).json({ error: 'code and djId are required' });
    await db.collection('promoCodes').doc(id).set({
      djId,
      label: label || '',
      active: true,
      usedCount: 0,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    res.json({ code: id, djId, active: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Admin: list codes
app.get('/api/admin/promo', requireAdmin, async (req, res) => {
  try {
    const snap = await db.collection('promoCodes').get();
    res.json(snap.docs.map(d => ({ code: d.id, ...d.data() })));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Admin: turn a code off  { code }
app.post('/api/admin/promo/disable', requireAdmin, async (req, res) => {
  try {
    const id = normalizeCode(req.body.code);
    const ref = db.collection('promoCodes').doc(id);
    if (!(await ref.get()).exists) return res.status(404).json({ error: 'Code not found' });
    await ref.update({ active: false });
    res.json({ code: id, active: false });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ─── SUBMIT REQUEST (guest submits this) ──────────────────
app.post('/requests', async (req, res) => {
  try {
    const { djId, songName, artistName, tipAmount, guestName, message, paymentIntentId, promoCode } = req.body;
    if (!djId || !songName) {
      return res.status(400).json({ error: 'djId and songName are required' });
    }

    // Optional promo code: must be active and belong to this DJ (checked server-side)
    let promo = null;
    if (promoCode) {
      promo = await getValidPromo(promoCode, djId);
      if (!promo) return res.status(400).json({ error: 'Invalid promo code' });
    }

    // Partner mode: tips are paid straight to the DJ's PayPal, so record which account
    // (for refunds) and exclude them from the old batched payouts.
    let directMerchantId = null;
    if (PARTNER_MODE && paymentIntentId && tipAmount > 0) {
      const djSnap = await db.collection('users').doc(djId).get();
      directMerchantId = djSnap.exists ? (djSnap.data().paypalMerchantId || null) : null;
    }

    const request = {
      // Which PayPal environment took the payment, so only the matching server refunds it
      ...(paymentIntentId && tipAmount > 0 ? { paypalEnv: SERVER_ENV } : {}),
      ...(promo ? { promoCode: promo.id } : {}),
      ...(directMerchantId ? { paypalMerchantId: directMerchantId, paypalPayoutStatus: 'direct' } : {}),
      djId,
      song: songName,
      artist: artistName || '',
      note: message || '',
      tip: tipAmount ? `$${tipAmount}` : null,
      tipAmount: tipAmount || 0,
      paymentIntentId: paymentIntentId || null,
      guestName: guestName || 'Anonymous',
      status: 'pending',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    const ref = await db.collection('requests').add(request);
    if (promo) {
      await promo.ref.update({ usedCount: admin.firestore.FieldValue.increment(1) }).catch(() => {});
    }

    try {
      const djDoc = await db.collection('users').doc(djId).get();
      const pushToken = djDoc.exists ? djDoc.data().expoPushToken : null;
      if (pushToken) {
        await fetch('https://exp.host/--/api/v2/push/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            to: pushToken,
            title: '🎵 New Song Request!',
            body: `${guestName || 'Someone'} wants to hear "${songName}"${tipAmount ? ` · $${tipAmount} tip` : ''}`,
            sound: 'default',
            data: { requestId: ref.id },
          }),
        });
      }
    } catch (pushError) {
      console.error('Push notification failed:', pushError.message);
    }

    res.json({ id: ref.id, ...request });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ─── GET REQUESTS FOR DJ ──────────────────────────────────
app.get('/requests/:djId', async (req, res) => {
  try {
    const snapshot = await db.collection('requests')
      .where('djId', '==', req.params.djId)
      .orderBy('createdAt', 'desc')
      .limit(50)
      .get();
    const requests = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    res.json(requests);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ─── REFUNDS ──────────────────────────────────────────────
// The DJ app declines a request by writing status:'declined' straight to Firestore, so the
// server watches for that and refunds the guest. Safe to call repeatedly: the first call
// claims the refund inside a transaction, later calls do nothing.
async function refundDeclinedRequest(requestId) {
  const ref = db.collection('requests').doc(requestId);
  const claimed = await db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    const d = snap.data();
    if (!d || d.status !== 'declined' || !d.paymentIntentId || !(d.tipAmount > 0)) return null;
    if (d.refundStatus) return null;               // already refunded / in progress / failed
    if (d.paypalEnv !== SERVER_ENV) return null;   // payment belongs to the other environment
    t.update(ref, { refundStatus: 'processing', refundStartedAt: admin.firestore.FieldValue.serverTimestamp() });
    return d;
  });
  if (!claimed) return;

  try {
    const accessToken = await getAccessToken();
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'PayPal-Request-Id': `refund-${requestId}`,  // PayPal ignores duplicates of the same refund
    };
    if (PARTNER_MODE && claimed.paypalMerchantId) {
      // Refund on behalf of the DJ whose account received the tip
      headers['PayPal-Auth-Assertion'] = authAssertion(claimed.paypalMerchantId);
      headers['PayPal-Partner-Attribution-Id'] = BN_CODE;
    }
    const r = await axios.post(
      `${PAYPAL_API}/v2/payments/captures/${claimed.paymentIntentId}/refund`,
      {},
      { headers }
    );
    await ref.update({ refundStatus: 'refunded', refundId: r.data.id || null, refundedAt: admin.firestore.FieldValue.serverTimestamp() });
    console.log(`PayPal refund issued for capture ${claimed.paymentIntentId} (request ${requestId}), refund ${r.data.id}`);
  } catch (err) {
    const detail = err.response?.data || err.message;
    console.error('PayPal refund failed:', JSON.stringify(detail));
    await ref.update({ refundStatus: 'failed', refundError: JSON.stringify(detail).slice(0, 500) }).catch(() => {});

    // Tell the DJ the refund could not be completed (e.g. not enough balance in their PayPal account)
    try {
      const issue = JSON.stringify(detail);
      const lowBalance = /INSUFFICIENT|BALANCE|FUNDS/i.test(issue);
      const djDoc = await db.collection('users').doc(claimed.djId).get();
      const pushToken = djDoc.exists ? djDoc.data().expoPushToken : null;
      if (pushToken) {
        await fetch('https://exp.host/--/api/v2/push/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            to: pushToken,
            title: 'Refund could not be completed',
            body: lowBalance
              ? `Your PayPal balance is too low to refund the $${claimed.tipAmount} tip for "${claimed.song}". Add funds, or refund it from your PayPal account.`
              : `We couldn't refund the $${claimed.tipAmount} tip for "${claimed.song}". Please refund it from your PayPal account.`,
            sound: 'default',
            data: { requestId },
          }),
        });
      }
    } catch (pushErr) {
      console.error('Refund-failure notification failed:', pushErr.message);
    }
  }
}

// Watch for declined requests paid in this server's PayPal environment
db.collection('requests')
  .where('status', '==', 'declined')
  .where('paypalEnv', '==', SERVER_ENV)
  .onSnapshot(
    (snap) => snap.docChanges().forEach((c) => {
      if (c.type !== 'removed') refundDeclinedRequest(c.doc.id).catch((e) => console.error('Refund watcher error:', e.message));
    }),
    (err) => console.error('Refund watcher stopped:', err.message)
  );

// ─── UPDATE REQUEST STATUS (DJ must be signed in and own the request) ──
app.patch('/requests/:requestId', requireDjAuth, async (req, res) => {
  try {
    const { status } = req.body;
    if (!['accepted', 'declined', 'played'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    const docRef = db.collection('requests').doc(req.params.requestId);
    const docSnap = await docRef.get();
    if (!docSnap.exists) return res.status(404).json({ error: 'Request not found' });
    if (docSnap.data().djId !== req.djId) return res.status(403).json({ error: 'Not your request' });

    await docRef.update({ status, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    // The Firestore watcher issues the refund when status becomes 'declined'
    res.json({ success: true, status });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ─── GET SINGLE REQUEST STATUS ────────────────────────────
app.get('/request-status/:requestId', async (req, res) => {
  try {
    const doc = await db.collection('requests').doc(req.params.requestId).get();
    if (!doc.exists) return res.status(404).json({ error: 'Request not found' });
    const data = doc.data();
    res.set('Cache-Control', 'no-store');
    res.json({ id: doc.id, status: data.status, songName: data.song });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ─── FOLLOW DJ ────────────────────────────────────────────
app.post('/follow', async (req, res) => {
  try {
    const { djId, email } = req.body;
    if (!djId || !email) {
      return res.status(400).json({ error: 'djId and email are required' });
    }
    await db.collection('followers').add({
      djId,
      email,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ─── HEALTH CHECK ─────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({ status: 'PrimeDJ Server running!' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));

// ---- PayPal Multiparty: Onboarding Completion ----
app.get('/api/paypal/onboarding-complete', async (req, res) => {
  // Unsafe: it trusts query params. Replaced by /api/partner/onboarding-return in partner mode.
  if (PARTNER_MODE) return res.status(410).send('Use the new onboarding flow.');
  try {
    const { dj: djId, merchantId, merchantIdInPayPal } = req.query;
    const finalMerchantId = merchantIdInPayPal || merchantId;

    if (!djId || !finalMerchantId) {
      return res.status(400).send('Missing DJ ID or merchant ID');
    }

    await db.collection('users').doc(djId).update({
      paypalMerchantId: finalMerchantId,
    });

    res.redirect(`https://primedj.app/dj/${djId}?onboarding=success`);
  } catch (err) {
    console.error('PayPal onboarding-complete error:', err.message);
    res.status(500).send('Onboarding completion failed');
  }
});

const axios = require('axios');
require('./apiLog'); // sandbox-only PayPal API call logging (no-op in live mode)
const { getAccessToken, PAYPAL_API, BN_CODE, authAssertion } = require('./paypalClient');

// PARTNER_MODE=true turns on the PayPal Complete Payments (partner) flow:
// tips go to the DJ's own PayPal account and PrimeDJ takes a platform fee.
// Leave it off on the live server until PayPal certifies the integration.
const PARTNER_MODE = process.env.PARTNER_MODE === 'true';
const PLATFORM_FEE_RATE = 0.05;

// ---- PayPal Multiparty: DJ Onboarding ----
app.post('/api/paypal/onboard-dj', async (req, res) => {
  try {
    const { djId, email } = req.body;
    const accessToken = await getAccessToken();

    const response = await axios.post(
      `${PAYPAL_API}/v2/customer/partner-referrals`,
      {
        tracking_id: djId,
        partner_config_override: {
          return_url: `https://primedj-server-production.up.railway.app/api/paypal/onboarding-complete?dj=${djId}`,
        },
        operations: [{
          operation: 'API_INTEGRATION',
          api_integration_preference: {
            rest_api_integration: {
              integration_method: 'PAYPAL',
              integration_type: 'THIRD_PARTY',
              third_party_details: {
                features: ['PAYMENT', 'REFUND'],
              },
            },
          },
        }],
        products: ['EXPRESS_CHECKOUT'],
        legal_consents: [{ type: 'SHARE_DATA_CONSENT', granted: true }],
      },
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );

    const links = response.data.links;
    const actionUrl = links.find(l => l.rel === 'action_url')?.href;

    res.json({ onboardingUrl: actionUrl });
  } catch (err) {
    console.error('PayPal onboarding error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to create onboarding link' });
  }
});

// ---- PayPal Payouts: Batched DJ Payouts ----
app.post('/api/paypal/run-payouts', requireAdmin, async (req, res) => {
  try {
    const accessToken = await getAccessToken();

    // Get all tip requests not yet paid out
    const snap = await db.collection('requests')
      .where('tipAmount', '>', 0)
      .get();

    const owedByDj = {};
    const requestIdsByDj = {};

    snap.forEach(doc => {
      const data = doc.data();
      if (data.paypalPayoutStatus) return; // 'paid' (batched) or 'direct' (partner flow) = already settled
      const djId = data.djId;
      if (!djId) return;
      owedByDj[djId] = (owedByDj[djId] || 0) + data.tipAmount;
      requestIdsByDj[djId] = requestIdsByDj[djId] || [];
      requestIdsByDj[djId].push(doc.id);
    });

    const djIds = Object.keys(owedByDj);
    if (djIds.length === 0) {
      return res.json({ message: 'No unpaid tips found.' });
    }

    const items = [];
    const paidDjIds = []; // only DJs actually included in this payout batch
    const skippedDjIds = []; // DJs with tips owed but no PayPal email yet
    for (const djId of djIds) {
      const djDoc = await db.collection('users').doc(djId).get();
      const djData = djDoc.data();
      if (!djData || !djData.paypalEmail) { skippedDjIds.push(djId); continue; }

      const grossAmount = owedByDj[djId];
      const platformFee = grossAmount * 0.05;
      const netAmount = (grossAmount - platformFee).toFixed(2);

      items.push({
        recipient_type: 'EMAIL',
        amount: { value: netAmount, currency: 'USD' },
        receiver: djData.paypalEmail,
        note: `PrimeDJ tip payout (${requestIdsByDj[djId].length} requests)`,
        sender_item_id: djId,
      });
      paidDjIds.push(djId);
    }

    if (items.length === 0) {
      return res.json({ message: 'No DJs with a PayPal email on file.' });
    }

    const response = await axios.post(
      `${PAYPAL_API}/v1/payments/payouts`,
      {
        sender_batch_header: {
          sender_batch_id: `primedj_batch_${Date.now()}`,
          email_subject: 'You have a PrimeDJ tip payout!',
        },
        items,
      },
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );

    // Mark ONLY the requests of DJs that were actually paid (in chunks, Firestore limits batches to 500 writes)
    const paidRequestIds = paidDjIds.flatMap(djId => requestIdsByDj[djId] || []);
    for (let i = 0; i < paidRequestIds.length; i += 400) {
      const batch = db.batch();
      for (const reqId of paidRequestIds.slice(i, i + 400)) {
        batch.update(db.collection('requests').doc(reqId), { paypalPayoutStatus: 'paid' });
      }
      await batch.commit();
    }

    res.json({
      message: 'Payout batch sent successfully.',
      batchId: response.data.batch_header.payout_batch_id,
      djsPaid: items.length,
      djsSkippedNoPaypalEmail: skippedDjIds.length,
    });
  } catch (err) {
    console.error('PayPal payout error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to process payouts' });
  }
});

// ---- PayPal Standard Checkout: Create Order ----
app.post('/api/paypal/create-order', async (req, res) => {
  try {
    const { tipAmount } = req.body;
    if (!tipAmount || tipAmount <= 0) {
      return res.status(400).json({ error: 'A positive tipAmount is required' });
    }
    if (PARTNER_MODE) return await createPartnerOrder(req, res);
    const accessToken = await getAccessToken();

    const response = await axios.post(
      `${PAYPAL_API}/v2/checkout/orders`,
      {
        intent: 'CAPTURE',
        purchase_units: [{
          amount: {
            currency_code: 'USD',
            value: Number(tipAmount).toFixed(2),
          },
        }],
      },
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
    );

    res.json({ orderId: response.data.id });
  } catch (err) {
    console.error('PayPal create-order error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to create PayPal order' });
  }
});

// ---- PayPal Standard Checkout: Capture Order ----
app.post('/api/paypal/capture-order', async (req, res) => {
  try {
    const { orderId } = req.body;
    if (!orderId) return res.status(400).json({ error: 'orderId is required' });
    if (PARTNER_MODE) return await capturePartnerOrder(req, res);
    const accessToken = await getAccessToken();

    const response = await axios.post(
      `${PAYPAL_API}/v2/checkout/orders/${orderId}/capture`,
      {},
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
    );

    const captureId = response.data.purchase_units?.[0]?.payments?.captures?.[0]?.id || response.data.id;
    res.json({ id: captureId, status: response.data.status });
  } catch (err) {
    console.error('PayPal capture-order error:', err.response?.data || err.message);
    const pp = err.response?.data;
    res.status(500).json({
      error: 'Failed to capture PayPal order',
      // Sandbox only: show PayPal's reason so we can debug. Never exposed in live mode.
      ...(process.env.PAYPAL_MODE !== 'live' && pp ? {
        detail: { name: pp.name, message: pp.message, issues: (pp.details || []).map(d => d.issue || d.description), debug_id: pp.debug_id },
      } : {}),
    });
  }
});

// ═══════════════════════════════════════════════════════════
//  PARTNER MODE — PayPal Complete Payments (Connected Path)
//  Only active when PARTNER_MODE=true
// ═══════════════════════════════════════════════════════════
const PARTNER_MERCHANT_ID = process.env.PAYPAL_PARTNER_MERCHANT_ID; // payer ID of the API-caller account
const SERVER_URL = process.env.PUBLIC_SERVER_URL || 'https://primedj-server-production.up.railway.app';
const SITE_URL = process.env.SITE_URL || 'https://primedj.app';

function partnerOnly(req, res, next) {
  if (!PARTNER_MODE) return res.status(404).json({ error: 'Not found' });
  next();
}

// DJ must be signed in (Firebase ID token). The DJ's ID is the Firebase UID, never a client-supplied value.
async function requireDjAuth(req, res, next) {
  try {
    const header = req.get('authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Sign in required' });
    const decoded = await admin.auth().verifyIdToken(token);
    const snap = await db.collection('users').doc(decoded.uid).get();
    if (!snap.exists) return res.status(403).json({ error: 'No DJ profile found' });
    req.djId = decoded.uid;
    req.djData = snap.data();
    next();
  } catch (e) {
    res.status(401).json({ error: 'Invalid session' });
  }
}

// Ask PayPal for the seller's current state and store it on the DJ profile.
async function refreshSellerStatus(djId, merchantId) {
  const token = await getAccessToken();
  const r = await axios.get(
    `${PAYPAL_API}/v1/customer/partners/${PARTNER_MERCHANT_ID}/merchant-integrations/${merchantId}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const d = r.data;
  // Debug (no personal data): which fields did PayPal return for this seller?
  console.log('Seller status fields:', Object.keys(d).join(','), '| has primary_email:', !!d.primary_email);
  const scopes = (d.oauth_integrations || []).flatMap(o => (o.oauth_third_party || []).flatMap(t => t.scopes || []));
  const paymentsReceivable = d.payments_receivable === true;
  const primaryEmailConfirmed = d.primary_email_confirmed === true;
  const consentGranted = (d.oauth_integrations || []).length > 0;
  const ready = paymentsReceivable && primaryEmailConfirmed && consentGranted;

  const status = {
    paypalMerchantId: merchantId,
    paypalAccountEmail: d.primary_email || null,
    paypalLegalName: d.legal_name || null,
    paypalPaymentsReceivable: paymentsReceivable,
    paypalPrimaryEmailConfirmed: primaryEmailConfirmed,
    paypalConsentGranted: consentGranted,
    paypalScopes: scopes,
    paypalReadyToTransact: ready,
    paypalStatusCheckedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  await db.collection('users').doc(djId).update(status);
  return { ...status, paypalStatusCheckedAt: undefined, fields: Object.keys(d), emailFields: ['primary_email', 'email', 'legal_name'].filter(k => d[k]) };
}

function sellerMessage(s) {
  if (s.paypalReadyToTransact) return 'Your PayPal account is connected and ready to receive tips.';
  if (!s.paypalPrimaryEmailConfirmed) return 'Attention: Please confirm your email address on https://www.paypal.com/businessprofile/settings in order to receive payments! You currently cannot receive payments.';
  if (!s.paypalPaymentsReceivable) return 'Attention: You currently cannot receive payments due to restriction on your PayPal account. Please reach out to PayPal Customer Support or connect to https://www.paypal.com for more information.';
  if (!s.paypalConsentGranted) return 'There is an issue with your PayPal onboarding. Please connect again and grant PrimeDJ permission.';
  return 'Your PayPal connection is not ready yet.';
}

// 1) DJ starts onboarding → returns PayPal sign-up link
app.post('/api/partner/onboard', partnerOnly, requireDjAuth, async (req, res) => {
  try {
    if (!PARTNER_MERCHANT_ID) return res.status(503).json({ error: 'Partner merchant ID not configured' });
    const djId = req.djId;
    const trackingId = `${djId}-${Date.now()}`; // unique per request (PayPal best practice)
    await db.collection('paypalOnboarding').doc(trackingId).set({
      djId,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    const accessToken = await getAccessToken();
    // Pre-fill the DJ's email only in live. In sandbox it can collide with test personal accounts.
    const email = SERVER_ENV === 'live' ? req.djData.email : null;
    const response = await axios.post(
      `${PAYPAL_API}/v2/customer/partner-referrals`,
      {
        tracking_id: trackingId,
        ...(email ? { customer_data: { customer_type: 'MERCHANT', person_details: { email_address: email } } } : {}),
        partner_config_override: {
          return_url: `${SERVER_URL}/api/partner/onboarding-return?t=${encodeURIComponent(trackingId)}`,
          return_url_description: 'Return to PrimeDJ',
        },
        operations: [{
          operation: 'API_INTEGRATION',
          api_integration_preference: {
            rest_api_integration: {
              integration_method: 'PAYPAL',
              integration_type: 'THIRD_PARTY',
              third_party_details: { features: ['PAYMENT', 'REFUND', 'PARTNER_FEE', 'ACCESS_MERCHANT_INFORMATION'] },
            },
          },
        }],
        products: ['PPCP'],
        legal_consents: [{ type: 'SHARE_DATA_CONSENT', granted: true }],
      },
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
    );
    const actionUrl = (response.data.links || []).find(l => l.rel === 'action_url')?.href;
    res.json({ onboardingUrl: actionUrl });
  } catch (err) {
    console.error('Partner onboard error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Failed to create onboarding link' });
  }
});

// 2) PayPal sends the DJ back here. We ignore any IDs in the URL and ask PayPal who completed onboarding.
app.get('/api/partner/onboarding-return', partnerOnly, async (req, res) => {
  try {
    const trackingId = String(req.query.t || '');
    const pending = await db.collection('paypalOnboarding').doc(trackingId).get();
    if (!pending.exists) return res.redirect(`${SITE_URL}/connect-paypal?status=error`);
    const { djId } = pending.data();

    const token = await getAccessToken();
    const r = await axios.get(
      `${PAYPAL_API}/v1/customer/partners/${PARTNER_MERCHANT_ID}/merchant-integrations`,
      { params: { tracking_id: trackingId }, headers: { Authorization: `Bearer ${token}` } }
    );
    const merchantId = r.data.merchant_id;
    if (!merchantId) return res.redirect(`${SITE_URL}/connect-paypal?status=error`);

    await refreshSellerStatus(djId, merchantId);
    res.redirect(`${SITE_URL}/connect-paypal?status=done`);
  } catch (err) {
    console.error('Partner onboarding-return error:', err.response?.data || err.message);
    res.redirect(`${SITE_URL}/connect-paypal?status=error`);
  }
});

// Pay Later offers: on by default, the DJ can turn them off
app.post('/api/partner/settings', partnerOnly, requireDjAuth, async (req, res) => {
  try {
    if (typeof req.body.payLaterEnabled !== 'boolean') return res.status(400).json({ error: 'payLaterEnabled must be true or false' });
    await db.collection('users').doc(req.djId).update({ payLaterEnabled: req.body.payLaterEnabled });
    res.json({ payLaterEnabled: req.body.payLaterEnabled });
  } catch (err) {
    res.status(500).json({ error: 'Could not save setting' });
  }
});

// 3) DJ checks their connection status (also re-checks with PayPal)
app.get('/api/partner/status', partnerOnly, requireDjAuth, async (req, res) => {
  try {
    const d = req.djData;
    if (!d.paypalMerchantId) return res.json({ connected: false });
    const s = await refreshSellerStatus(req.djId, d.paypalMerchantId);
    res.json({
      connected: true,
      merchantId: s.paypalMerchantId,
      email: s.paypalAccountEmail,
      legalName: s.paypalLegalName,
      scopes: s.paypalScopes,
      ready: s.paypalReadyToTransact,
      message: sellerMessage(s),
      payLaterEnabled: d.payLaterEnabled !== false, // on by default
      debugFields: s.fields,        // temporary: which fields PayPal returned
      debugEmailFields: s.emailFields,
    });
  } catch (err) {
    console.error('Partner status error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Could not check PayPal status' });
  }
});

// 4) DJ disconnects. PrimeDJ cannot revoke permissions at PayPal, so we simply "forget" the account.
app.post('/api/partner/disconnect', partnerOnly, requireDjAuth, async (req, res) => {
  try {
    const del = admin.firestore.FieldValue.delete();
    await db.collection('users').doc(req.djId).update({
      paypalMerchantId: del,
      paypalAccountEmail: del,
      paypalPaymentsReceivable: del,
      paypalPrimaryEmailConfirmed: del,
      paypalConsentGranted: del,
      paypalScopes: del,
      paypalReadyToTransact: del,
      paypalStatusCheckedAt: del,
    });
    res.json({ connected: false });
  } catch (err) {
    res.status(500).json({ error: 'Could not disconnect' });
  }
});

// 5) PayPal webhooks (signature verified). An event only means "re-check this seller".
app.post('/api/partner/webhook', partnerOnly, async (req, res) => {
  try {
    if (!process.env.PAYPAL_WEBHOOK_ID) return res.status(503).json({ error: 'Webhook not configured' });
    const token = await getAccessToken();
    const verify = await axios.post(
      `${PAYPAL_API}/v1/notifications/verify-webhook-signature`,
      {
        auth_algo: req.get('paypal-auth-algo'),
        cert_url: req.get('paypal-cert-url'),
        transmission_id: req.get('paypal-transmission-id'),
        transmission_sig: req.get('paypal-transmission-sig'),
        transmission_time: req.get('paypal-transmission-time'),
        webhook_id: process.env.PAYPAL_WEBHOOK_ID,
        webhook_event: req.body,
      },
      { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
    );
    if (verify.data.verification_status !== 'SUCCESS') return res.status(400).json({ error: 'Bad signature' });

    const event = req.body;
    const merchantId = event.resource?.merchant_id || event.resource?.merchant_id_in_paypal;
    if (merchantId) {
      const q = await db.collection('users').where('paypalMerchantId', '==', merchantId).limit(1).get();
      if (!q.empty) {
        const djId = q.docs[0].id;
        if (event.event_type === 'MERCHANT.PARTNER-CONSENT.REVOKED') {
          await db.collection('users').doc(djId).update({ paypalConsentGranted: false, paypalReadyToTransact: false });
        } else {
          await refreshSellerStatus(djId, merchantId);
        }
      }
    }
    res.json({ received: true });
  } catch (err) {
    console.error('Partner webhook error:', err.response?.data || err.message);
    res.status(500).json({ error: 'Webhook failed' });
  }
});

// ---- Partner checkout: create order (tip goes to the DJ, PrimeDJ takes the platform fee) ----
async function createPartnerOrder(req, res) {
  const { djId, tipAmount } = req.body;
  const tip = Number(tipAmount);
  if (!djId) return res.status(400).json({ error: 'djId is required' });
  if (!(tip >= 1 && tip <= 500)) return res.status(400).json({ error: 'Tip must be between $1 and $500' });

  const djSnap = await db.collection('users').doc(djId).get();
  const dj = djSnap.exists ? djSnap.data() : null;
  if (!dj || !dj.paypalMerchantId || !dj.paypalReadyToTransact) {
    return res.status(409).json({ error: 'This DJ cannot accept PayPal tips right now' });
  }

  const value = tip.toFixed(2);
  const fee = Math.round(tip * PLATFORM_FEE_RATE * 100) / 100;
  const accessToken = await getAccessToken();

  const response = await axios.post(
    `${PAYPAL_API}/v2/checkout/orders`,
    {
      intent: 'CAPTURE',
      purchase_units: [{
        reference_id: `tip_${djId}_${Date.now()}`,
        description: 'PrimeDJ song request tip',
        custom_id: djId,
        soft_descriptor: 'PRIMEDJ',
        amount: {
          currency_code: 'USD',
          value,
          breakdown: { item_total: { currency_code: 'USD', value } },
        },
        items: [{
          name: 'Song request tip',
          description: `Tip for ${dj.name || 'DJ'}`,
          quantity: '1',
          unit_amount: { currency_code: 'USD', value },
          category: 'DIGITAL_GOODS',
        }],
        payee: { merchant_id: dj.paypalMerchantId },
        payment_instruction: {
          disbursement_mode: 'INSTANT',
          ...(fee >= 0.01 ? { platform_fees: [{ amount: { currency_code: 'USD', value: fee.toFixed(2) } }] } : {}),
        },
      }],
      payment_source: {
        paypal: {
          experience_context: {
            shipping_preference: 'NO_SHIPPING',
            user_action: 'PAY_NOW',
            return_url: SITE_URL,
            cancel_url: SITE_URL,
          },
        },
      },
    },
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'PayPal-Partner-Attribution-Id': BN_CODE,
        'PayPal-Request-Id': crypto.randomUUID(),
      },
    }
  );
  res.json({ orderId: response.data.id });
}

async function capturePartnerOrder(req, res) {
  const { orderId, djId } = req.body;
  if (!djId) return res.status(400).json({ error: 'djId is required' });
  const djSnap = await db.collection('users').doc(djId).get();
  const merchantId = djSnap.exists ? djSnap.data().paypalMerchantId : null;
  if (!merchantId) return res.status(409).json({ error: 'DJ has no connected PayPal account' });

  const accessToken = await getAccessToken();
  const response = await axios.post(
    `${PAYPAL_API}/v2/checkout/orders/${orderId}/capture`,
    {},
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'PayPal-Partner-Attribution-Id': BN_CODE,
        // No PayPal-Auth-Assertion here: the order was created by the platform with the DJ as payee,
        // so it must be captured by the platform too (asserting the seller gives RESOURCE_NOT_FOUND).
        'PayPal-Request-Id': crypto.randomUUID(),
      },
    }
  );
  const captureId = response.data.purchase_units?.[0]?.payments?.captures?.[0]?.id || response.data.id;
  res.json({
    id: captureId,
    status: response.data.status,
    paymentSource: Object.keys(response.data.payment_source || {})[0] || 'paypal',
    payerEmail: response.data.payer?.email_address || null,
  });
}
