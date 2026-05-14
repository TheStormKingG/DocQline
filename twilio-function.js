/**
 * DocQline — Twilio Serverless Function
 * Deploy via Twilio Console → Functions → Services. Set env vars:
 *   TWILIO_PHONE_NUMBER        — SMS sender (E.164)
 *   ALLOWED_ORIGINS            — comma-separated list of allowed Origin headers
 *   WHATSAPP_FROM              — optional: WhatsApp sender (defaults to sandbox)
 */

const { isValidE164, sanitizeOrigin } = require(Runtime.getFunctions()['twilio-function.helpers'].path);

exports.handler = function (context, event, callback) {
  const response = new Twilio.Response();

  const allowedOrigins = (context.ALLOWED_ORIGINS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
  const requestOrigin = event.request && event.request.headers && event.request.headers.origin;
  const allowOrigin = sanitizeOrigin(requestOrigin, allowedOrigins);

  response.setHeaders({
    ...(allowOrigin ? { 'Access-Control-Allow-Origin': allowOrigin, 'Vary': 'Origin' } : {}),
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
  });

  if (event.request && event.request.method === 'OPTIONS') {
    response.setStatusCode(allowOrigin ? 200 : 403);
    response.setBody('{}');
    return callback(null, response);
  }

  if (!allowOrigin) {
    response.setStatusCode(403);
    response.setBody(JSON.stringify({ error: 'Origin not allowed' }));
    return callback(null, response);
  }

  const to      = event.to;
  const message = event.message;
  const channel = (event.channel || 'WHATSAPP').toUpperCase();

  if (!to || !message) {
    response.setStatusCode(400);
    response.setBody(JSON.stringify({ error: 'Missing required fields: to, message' }));
    return callback(null, response);
  }

  if (!isValidE164(to)) {
    response.setStatusCode(400);
    response.setBody(JSON.stringify({ error: 'Invalid phone number format (expected E.164)' }));
    return callback(null, response);
  }

  if (channel === 'SMS' && !context.TWILIO_PHONE_NUMBER) {
    console.error('TWILIO_PHONE_NUMBER not configured');
    response.setStatusCode(503);
    response.setBody(JSON.stringify({ error: 'SMS sender not configured' }));
    return callback(null, response);
  }

  let client;
  try {
    client = context.getTwilioClient();
  } catch (err) {
    console.error('Twilio client init failed:', err && err.message);
    response.setStatusCode(503);
    response.setBody(JSON.stringify({ error: 'Notification service unavailable' }));
    return callback(null, response);
  }

  const whatsappFrom = context.WHATSAPP_FROM || 'whatsapp:+14155238886';
  const toFormatted   = channel === 'WHATSAPP' ? `whatsapp:${to}` : to;
  const fromFormatted = channel === 'WHATSAPP' ? whatsappFrom : context.TWILIO_PHONE_NUMBER;

  client.messages
    .create({ body: message, from: fromFormatted, to: toFormatted })
    .then((msg) => {
      response.setStatusCode(200);
      response.setBody(JSON.stringify({ success: true, sid: msg.sid }));
      callback(null, response);
    })
    .catch((err) => {
      console.error('Twilio send error:', err && err.message); // server-side log only
      response.setStatusCode(502);
      response.setBody(JSON.stringify({ error: 'Notification failed' })); // no leak to client
      callback(null, response);
    });
};
