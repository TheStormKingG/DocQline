// Helpers used by the Twilio serverless function. Split into a separate file
// so they can be unit-tested under Vitest (the Twilio runtime doesn't expose
// any module system the test harness can import directly).

const E164_RE = /^\+[1-9]\d{6,14}$/;

function isValidE164(value) {
  if (typeof value !== 'string') return false;
  return E164_RE.test(value);
}

function sanitizeOrigin(origin, allowed) {
  if (!origin) return null;
  return allowed.includes(origin) ? origin : null;
}

module.exports = { isValidE164, sanitizeOrigin };
