const crypto = require('crypto');

const DAILY_LINE_LIMIT = 3;

// ─── Silent Room API Routes ───────────────────────────────────────────────────
function registerSilentRoutes(app, deps) {
  const { apiLimiter, requireAuth, db, scanForSafety, HELPLINES, getCrisisPayload } = deps;

  const sl = {
    getRateCount: db.prepare(`
      SELECT COUNT(*) as c FROM silent_lines
      WHERE user_id = ?
        AND created_at >= datetime('now', '+5 hours', '+30 minutes', 'start of day', '-5 hours', '-30 minutes')
        AND status IN ('pending', 'approved')
    `),
    insertApproved: db.prepare(`
      INSERT INTO silent_lines (id, user_id, content, status, approved_at, expires_at)
      VALUES (?, ?, ?, 'approved', datetime('now'), datetime('now', '+7 days'))
    `),
    insertPending: db.prepare(`
      INSERT INTO silent_lines (id, user_id, content, status, expires_at)
      VALUES (?, ?, ?, 'pending', datetime('now', '+7 days'))
    `),
    setFlag: db.prepare(`UPDATE silent_lines SET moderation_flag = ? WHERE id = ?`),

    getFeed: db.prepare(`
      SELECT rowid, id, content, seen_count, resonance_count FROM silent_lines
      WHERE status = 'approved'
        AND expires_at > datetime('now')
        AND deleted_at IS NULL
      ORDER BY rowid DESC
      LIMIT ?
    `),
    getFeedAfter: db.prepare(`
      SELECT rowid, id, content, seen_count, resonance_count FROM silent_lines
      WHERE status = 'approved'
        AND expires_at > datetime('now')
        AND deleted_at IS NULL
        AND rowid < ?
      ORDER BY rowid DESC
      LIMIT ?
    `),

    // Presence: distinct writers today (IST day boundary)
    getPresenceCount: db.prepare(`
      SELECT COUNT(DISTINCT user_id) as c FROM silent_lines
      WHERE status = 'approved'
        AND created_at >= datetime('now', '+5 hours', '+30 minutes', 'start of day', '-5 hours', '-30 minutes')
        AND deleted_at IS NULL
    `),

    // Random approved line from someone else for post-submission screen
    getRandomLineExcludingUser: db.prepare(`
      SELECT content FROM silent_lines
      WHERE status = 'approved'
        AND user_id != ?
        AND expires_at > datetime('now')
        AND deleted_at IS NULL
      ORDER BY RANDOM()
      LIMIT 1
    `),

    getMine: db.prepare(`
      SELECT id, content, status, created_at, expires_at, seen_count, resonance_count
      FROM silent_lines
      WHERE user_id = ?
        AND status IN ('pending', 'approved')
        AND deleted_at IS NULL
      ORDER BY created_at DESC
    `),
    getById: db.prepare(`
      SELECT id, user_id FROM silent_lines WHERE id = ? AND deleted_at IS NULL
    `),
    getApprovedById: db.prepare(`
      SELECT id, resonance_count FROM silent_lines
      WHERE id = ?
        AND status = 'approved'
        AND expires_at > datetime('now')
        AND deleted_at IS NULL
    `),
    softDelete: db.prepare(`
      UPDATE silent_lines
      SET status = 'deleted', deleted_at = datetime('now')
      WHERE id = ? AND user_id = ? AND status != 'deleted'
    `),
    logCrisis: db.prepare(`INSERT INTO crisis_review (user_id, content) VALUES (?, encrypt_text(?))`),

    // Seen / resonance
    incrementSeen: db.prepare(`
      UPDATE silent_lines SET seen_count = seen_count + 1
      WHERE id = ? AND status = 'approved'
    `),
    hasResonated: db.prepare(`
      SELECT 1 FROM silent_resonance WHERE line_id = ? AND user_id = ?
    `),
    addResonance: db.prepare(`
      INSERT OR IGNORE INTO silent_resonance (line_id, user_id) VALUES (?, ?)
    `),
    incrementResonance: db.prepare(`
      UPDATE silent_lines SET resonance_count = resonance_count + 1 WHERE id = ?
    `),
    removeResonance: db.prepare(`
      DELETE FROM silent_resonance WHERE line_id = ? AND user_id = ?
    `),
    decrementResonance: db.prepare(`
      UPDATE silent_lines SET resonance_count = MAX(0, resonance_count - 1) WHERE id = ?
    `),
    getResonanceCount: db.prepare(`
      SELECT resonance_count FROM silent_lines WHERE id = ?
    `),
  };

  // GET /api/silent/presence — how many people wrote tonight
  app.get('/api/silent/presence', apiLimiter, requireAuth, (req, res) => {
    try {
      const count = sl.getPresenceCount.get().c;
      res.json({ count });
    } catch (e) {
      res.json({ count: 0 });
    }
  });

  // POST /api/silent — submit a line
  app.post('/api/silent', apiLimiter, requireAuth, async (req, res) => {
    try {
      const userId = req.session.userId;

      // Rate limit: 3 per day
      if (sl.getRateCount.get(userId).c >= DAILY_LINE_LIMIT) {
        // Next midnight IST (UTC+5:30), when the count above resets.
        const IST_MS = 330 * 60 * 1000;
        const tomorrow = new Date(Date.now() + IST_MS);
        tomorrow.setUTCHours(24, 0, 0, 0);
        tomorrow.setTime(tomorrow.getTime() - IST_MS);
        // `error` is what the app shows, so it carries the sentence; the
        // machine-readable reason goes in `code`.
        return res.status(429).json({
          error: 'You have shared three lines today. Come back tomorrow.',
          code: 'rate_limit',
          message: 'You have shared three lines today. Come back tomorrow.',
          retry_after: tomorrow.toISOString()
        });
      }

      // Validate
      const raw = req.body.content;
      if (!raw || typeof raw !== 'string') {
        return res.status(400).json({ error: 'Write something. The room is here when you\'re ready.' });
      }
      const content = raw.trim();
      if (!content) return res.status(400).json({ error: 'Write something. The room is here when you\'re ready.' });
      if (content.length > 200) return res.status(400).json({ error: 'Keep it to one line. The Silent Room is for what you can\'t fit in a longer post.' });
      if (!/\p{L}/u.test(content)) return res.status(400).json({ error: 'Use words.' });
      if (/https?:\/\/|www\./i.test(content)) return res.status(400).json({ error: 'No links here. Just words.' });

      // Crisis & PII
      const safety = scanForSafety(content);
      if (safety.crisis) {
        sl.logCrisis.run(userId, content);
        const crisis = getCrisisPayload(req);
        return res.status(200).json({
          id: null,
          status: 'crisis_intercepted',
          show_resources: true,
          message: crisis.message,
          helplines: crisis.helplines
        });
      }
      if (safety.pii) {
        return res.status(422).json({
          error: 'Take out anything that identifies you. The Silent Room is for what you feel, not who you are.'
        });
      }

      // OpenAI moderation (optional)
      let status = 'approved';
      let flag = null;
      if (process.env.OPENAI_API_KEY) {
        try {
          const mod = await callOpenAIModeration(content);
          if (mod.blocked) {
            return res.status(422).json({ error: 'The Silent Room is not for harm. Try writing what you actually feel underneath.' });
          }
          if (mod.pending) { status = 'pending'; flag = mod.flag; }
        } catch (e) {
          console.error('OpenAI moderation error, queuing for review:', e.message);
          status = 'pending';
        }
      }

      const id = 'sl_' + crypto.randomBytes(8).toString('hex');
      if (status === 'approved') {
        sl.insertApproved.run(id, userId, content);
      } else {
        sl.insertPending.run(id, userId, content);
        if (flag) sl.setFlag.run(flag, id);
      }

      // Fetch presence count + a random line for the transition screen
      const presenceCount = sl.getPresenceCount.get().c;
      const randomLine = sl.getRandomLineExcludingUser.get(userId);

      res.status(201).json({
        id,
        status,
        expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        presence_count: presenceCount,
        random_line: randomLine ? randomLine.content : null
      });
    } catch (e) {
      console.error('Silent create error:', e);
      res.status(500).json({ error: 'Failed to create line' });
    }
  });

  // GET /api/silent/feed — read the room
  app.get('/api/silent/feed', apiLimiter, requireAuth, (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit) || 20, 50);
      const cursor = req.query.cursor ? parseInt(req.query.cursor) : null;
      const rows = cursor
        ? sl.getFeedAfter.all(cursor, limit)
        : sl.getFeed.all(limit);

      const userId = req.session.userId;

      // Strip rowid, include counts
      const lines = rows.map(({ rowid, id, content, seen_count, resonance_count }) => {
        // Increment seen_count for each line the user loads
        sl.incrementSeen.run(id);
        const resonated = !!sl.hasResonated.get(id, userId);
        return { id, content, seen_count: seen_count + 1, resonance_count, resonated };
      });
      const next_cursor = rows.length === limit ? rows[rows.length - 1].rowid : null;
      res.json({ lines, next_cursor });
    } catch (e) {
      console.error('Silent feed error:', e);
      res.status(500).json({ error: 'Failed to load feed' });
    }
  });

  // POST /api/silent/:id/resonate — toggle resonance
  app.post('/api/silent/:id/resonate', apiLimiter, requireAuth, (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.session.userId;

      const line = sl.getApprovedById.get(id);
      if (!line) return res.status(404).json({ error: 'Line not found' });

      const existing = sl.hasResonated.get(id, userId);
      let resonated;
      if (existing) {
        // Un-resonate
        const removed = sl.removeResonance.run(id, userId);
        if (removed.changes) sl.decrementResonance.run(id);
        resonated = false;
      } else {
        // Resonate
        const added = sl.addResonance.run(id, userId);
        if (added.changes) sl.incrementResonance.run(id);
        resonated = true;
      }

      const updated = sl.getResonanceCount.get(id);
      res.json({ resonated, resonance_count: updated ? updated.resonance_count : 0 });
    } catch (e) {
      console.error('Silent resonate error:', e);
      res.status(500).json({ error: 'Failed to resonate' });
    }
  });

  // GET /api/silent/mine — user's own lines
  app.get('/api/silent/mine', apiLimiter, requireAuth, (req, res) => {
    try {
      // The daily count is worked out here, on the same Indian day the write
      // limit uses. The app used to count by UTC date from created_at, so
      // between midnight and 5:30 AM IST it counted the previous evening's
      // lines and locked the button although a write would have been allowed.
      const userId = req.session.userId;
      res.json({
        lines: sl.getMine.all(userId),
        today_count: sl.getRateCount.get(userId).c,
        daily_limit: DAILY_LINE_LIMIT
      });
    } catch (e) {
      console.error('Silent mine error:', e);
      res.status(500).json({ error: 'Failed to load your lines' });
    }
  });

  // DELETE /api/silent/:id — soft-delete own line
  app.delete('/api/silent/:id', apiLimiter, requireAuth, (req, res) => {
    try {
      const line = sl.getById.get(req.params.id);
      if (!line || line.user_id !== req.session.userId) {
        return res.status(404).json({ error: 'Not found' });
      }
      sl.softDelete.run(req.params.id, req.session.userId);
      res.status(204).end();
    } catch (e) {
      console.error('Silent delete error:', e);
      res.status(500).json({ error: 'Failed to delete line' });
    }
  });
}

// ─── OpenAI moderation helper ─────────────────────────────────────────────────
async function callOpenAIModeration(content) {
  const res = await fetch('https://api.openai.com/v1/moderations', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ input: content })
  });
  if (!res.ok) throw new Error(`OpenAI API returned ${res.status}`);
  const data = await res.json();
  if (!data.results?.[0]) throw new Error('OpenAI moderation returned empty results');
  const c = data.results[0].categories;
  if (c.hate || c.harassment || c.sexual || c['self-harm/instructions'] || c.violence) {
    return { blocked: true };
  }
  if (c['self-harm/intent']) return { pending: true, flag: 'self_harm_review' };
  return { blocked: false, pending: false };
}

// ─── Silent Room admin routes ─────────────────────────────────────────────────
function registerSilentAdminRoutes(app, deps) {
  const { requireAdmin, authLimiter, db } = deps;

  app.get('/admin/silent-pending', authLimiter, requireAdmin, (req, res) => {
    try {
      res.json(db.prepare(`
        SELECT id, content, created_at, moderation_flag, user_id
        FROM silent_lines
        WHERE status = 'pending' AND deleted_at IS NULL AND expires_at > datetime('now')
        ORDER BY created_at ASC LIMIT 50
      `).all());
    } catch (e) { res.status(500).json({ error: 'Failed to load pending lines' }); }
  });

  app.post('/admin/silent/approve/:id', authLimiter, requireAdmin, (req, res) => {
    try {
      const r = db.prepare(
        `UPDATE silent_lines SET status='approved', approved_at=datetime('now') WHERE id=? AND status='pending'`
      ).run(req.params.id);
      if (!r.changes) return res.status(404).json({ error: 'Not found or already processed' });
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: 'Failed to approve' }); }
  });

  app.post('/admin/silent/reject/:id', authLimiter, requireAdmin, (req, res) => {
    try {
      const r = db.prepare(
        `UPDATE silent_lines SET status='rejected' WHERE id=? AND status='pending'`
      ).run(req.params.id);
      if (!r.changes) return res.status(404).json({ error: 'Not found or already processed' });
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: 'Failed to reject' }); }
  });

  app.get('/admin/silent-flagged', authLimiter, requireAdmin, (req, res) => {
    try {
      res.json(db.prepare(
        `SELECT id, user_id, content, created_at FROM crisis_review ORDER BY created_at DESC LIMIT 50`
      ).all());
    } catch (e) { res.status(500).json({ error: 'Failed to load flagged content' }); }
  });

  app.post('/admin/silent/cleanup', authLimiter, requireAdmin, (req, res) => {
    try {
      const r = db.prepare(`
        DELETE FROM silent_lines
        WHERE expires_at < datetime('now')
           OR (deleted_at IS NOT NULL AND deleted_at < datetime('now', '-1 day'))
      `).run();
      res.json({ ok: true, deleted: r.changes });
    } catch (e) { res.status(500).json({ error: 'Cleanup failed' }); }
  });
}

module.exports = { registerSilentRoutes, registerSilentAdminRoutes };
