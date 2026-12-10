const MAX_BYTES = 32_768;
const DELIVERY_POST_TIMEOUT_MS = 25_000;
const DELIVERY_RECEIPT_TIMEOUT_MS = 10_000;
const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

function result(status, code, extraHeaders = {}) {
  return Response.json(
    status === 200 ? { success: true } : { success: false, code },
    { status, headers: { 'Cache-Control': 'no-store', ...extraHeaders } },
  );
}

async function readJson(request) {
  if (Number(request.headers.get('Content-Length')) > MAX_BYTES) return null;
  if (!request.body) return null;
  const reader = request.body.getReader();
  let bytes = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let value = '';
  try {
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      bytes += chunk.byteLength;
      if (bytes > MAX_BYTES) {
        await reader.cancel();
        return null;
      }
      value += decoder.decode(chunk, { stream: true });
    }
    return JSON.parse(value + decoder.decode());
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

function cleanField(input, max, optional = false, multiline = false) {
  if (input === undefined && optional) return '';
  if (typeof input !== 'string') return null;
  const value = input.trim();
  const controls = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  return (value || optional) && value.length <= max && !controls.test(value) ? value : null;
}

function googleWebAppUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === 'https://script.google.com' && !url.username && !url.password &&
      /^\/macros\/s\/[\w-]+\/exec$/.test(url.pathname) && !url.search && !url.hash) return url.href;
  } catch { /* deployment not configured */ }
  return '';
}

async function submitToGoogle(upstream, payload, isReview = false) {
  let stage = 'submit';
  const unconfirmed = (reason) => {
    // No visitor data, destination URLs or Google response bodies in logs.
    if (!isReview) console.warn('contact_delivery_unconfirmed', { stage, reason });
    return false;
  };
  try {
    // ContentService may put the receipt behind a one-time redirect. Fetch it
    // with GET, never repeating the POST that can already have sent the mail.
    const upstreamResponse = await fetch(upstream, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: AbortSignal.timeout(isReview ? 4_000 : DELIVERY_POST_TIMEOUT_MS),
    });
    let receipt = upstreamResponse;
    if (receipt.status === 302 || receipt.status === 303) {
      stage = 'redirect';
      const target = new URL(receipt.headers.get('Location') || '', upstream);
      if (target.origin !== 'https://script.googleusercontent.com' || target.username || target.password) {
        return unconfirmed('unexpected_redirect');
      }
      receipt = await fetch(target.href, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(isReview ? 5_000 : DELIVERY_RECEIPT_TIMEOUT_MS),
      });
    }
    if (!receipt.ok) return unconfirmed('upstream_status');
    stage = 'receipt';
    if (!isReview) {
      return (await receipt.text()).trim() === 'Success' || unconfirmed('unexpected_receipt');
    }
    const outcome = await receipt.json();
    return outcome?.success === true && outcome.route === 'review';
  } catch (error) {
    return unconfirmed(error?.name === 'TimeoutError' ? 'timeout' : 'request_error');
  }
}

export async function onRequest({ request, env }) {
  if (request.method !== 'POST') return result(405, 'method_not_allowed', { Allow: 'POST' });
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return result(415, 'invalid_input');
  }

  const hostname = new URL(request.url).hostname.toLowerCase();
  const allowed = (env.CONTACT_ALLOWED_HOSTNAMES || '').toLowerCase().split(',').map(host => host.trim());
  const turnstileSecret = env.TURNSTILE_SECRET_KEY;
  const upstream = googleWebAppUrl(env.CONTACT_GAS_URL);
  if (!upstream || !turnstileSecret || !allowed.includes(hostname)) {
    return result(503, 'unavailable');
  }

  const input = await readJson(request);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return result(400, 'invalid_input');
  const name = cleanField(input.name, 100);
  const email = cleanField(input.email, 254);
  const phone = cleanField(input.phone, 50, true);
  const message = cleanField(input.message, 5000, false, true);
  const token = cleanField(input.token, 2048);
  if (!name || !email || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) || phone === null || !message) {
    return result(400, 'invalid_input');
  }
  const fields = { name, email, phone, message };

  if (input.manualConfirmed !== true || !token) return result(403, 'verification_failed');

  async function rejectForReview() {
    // The optional review endpoint never calls the ordinary mail handler.
    // The destination may be link-shared: never forward any visitor-supplied data.
    const reviewUrl = googleWebAppUrl(env.CONTACT_REVIEW_GAS_URL);
    const reviewSecret = env.CONTACT_REVIEW_GAS_SHARED_SECRET;
    if (env.CONTACT_REVIEW_ENABLED === 'true' && reviewUrl && reviewUrl !== upstream &&
      typeof reviewSecret === 'string' && reviewSecret.length >= 32) {
      await submitToGoogle(reviewUrl, { reason: 'verification_rejected', reviewSecret }, true);
    }
    return result(403, 'verification_failed');
  }

  let verification;
  try {
    const verifyResponse = await fetch(VERIFY_URL, {
      method: 'POST',
      body: new URLSearchParams({ secret: turnstileSecret, response: token }),
      signal: AbortSignal.timeout(6_000),
    });
    if (!verifyResponse.ok) return result(503, 'unavailable');
    verification = await verifyResponse.json();
  } catch {
    return result(503, 'unavailable');
  }
  if (verification?.success !== true) {
    const codes = verification?.['error-codes'];
    if (Array.isArray(codes) && codes.length === 1 && codes[0] === 'invalid-input-response') {
      return rejectForReview();
    }
    if (Array.isArray(codes) && codes.length === 1 && codes[0] === 'timeout-or-duplicate') {
      return result(403, 'verification_failed');
    }
    return Array.isArray(codes) && codes.length ? result(503, 'unavailable') : result(403, 'verification_failed');
  }
  if (verification.action !== 'contact' || typeof verification.hostname !== 'string' ||
    verification.hostname.toLowerCase() !== hostname) {
    return result(403, 'verification_failed');
  }

  return await submitToGoogle(upstream, fields) ? result(200) : result(502, 'delivery_unconfirmed');
}
