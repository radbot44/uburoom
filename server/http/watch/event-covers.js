// @ts-check
'use strict';
const { MAX_BYTES } = require('../../event-covers');

/**
 * A watch night's own cover:
 *   POST /api/watch/events/covers        stages an image (JPEG, PNG or WebP, raw body) for
 *                                        Schedule or Save, answering { cover: token }
 *   GET  /api/watch/events/:eventId/cover the night's cover, for whoever can see the night
 */
function eventCoverRoutes({ watch, registry, authorized, allowedOrigin, json, throttle }) {
  const isGuest = actor => !actor?.userId || Boolean(actor.guestRoomId || registry?.isGuest?.(actor.userId));

  async function stage(req, res) {
    if (!allowedOrigin(req)) return json(res, 403, { error: 'Forbidden origin' });
    const auth = await authorized(req, true);
    if (!auth) return json(res, 401, { error: 'Sign in required' });
    if (isGuest(auth.actor) || !watch.events.canSchedule(auth.actor))
      return json(res, 403, { error: 'Scheduling events is limited on this server.' });
    if (!throttle('event-cover:' + auth.actor.userId, 20))
      return json(res, 429, { error: 'Too many cover uploads. Try again shortly.' });
    if (!/^image\/(jpeg|png|webp)$/.test(String(req.headers['content-type'] || '').split(';')[0]))
      return json(res, 415, { error: 'Use a JPEG, PNG or WebP cover image.' });
    if (Number(req.headers['content-length'] || 0) > MAX_BYTES)
      return json(res, 413, { error: 'Use a cover image of up to 1 MB.' });
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BYTES) return json(res, 413, { error: 'Use a cover image of up to 1 MB.' });
      chunks.push(chunk);
    }
    try {
      const owner = watch.roomState.store.account(auth.actor.userId);
      return json(res, 200, { cover: watch.events.covers.stage(owner, Buffer.concat(chunks, size)) });
    } catch (error) {
      return json(res, error.status || 400, { error: error.message });
    }
  }

  async function show(req, res, eventId) {
    const auth = await authorized(req, false);
    if (!auth) return json(res, 401, { error: 'Sign in required' });
    const event = watch.events.get(eventId);
    const record = event && watch.events.room(event.roomId);
    const cover = record && watch.events.visible(record, auth.actor) && watch.events.covers.get(eventId);
    if (!cover) return json(res, 404, { error: 'No cover' });
    res.writeHead(200, {
      'Content-Type': cover.type,
      'Content-Length': cover.bytes.length,
      'Cache-Control': 'private, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(cover.bytes);
  }

  async function route(req, res, url) {
    if (!watch.events) return false;
    if (url.pathname === '/api/watch/events/covers' && req.method === 'POST') {
      await stage(req, res);
      return true;
    }
    const match = /^\/api\/watch\/events\/([0-9a-f-]{36})\/cover$/i.exec(url.pathname);
    if (match && req.method === 'GET') {
      await show(req, res, match[1].toLowerCase());
      return true;
    }
    return false;
  }
  return { route };
}
module.exports = { eventCoverRoutes };
