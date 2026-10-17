import express from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { db, UPLOADS_DIR } from './db.js';
import {
  hashPassword,
  verifyPassword,
  createSession,
  forgetSession,
  forgetAllSessions,
  requireAuth,
  newToken,
  hashToken,
  lockMinutesLeft,
  recordFailure,
  clearFailures,
} from './auth.js';
import { store } from './store.js';
import { sendResetEmail } from './mailer.js';
import { annotateBlock, reExplainBlock, answerQuestion, ANSWER_LENGTHS } from './ai.js';
import { ingestPdf } from './ingest.js';
import { GLOSSARY } from './glossary.js';
import { gamesRouter } from './games.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
// On hosted deploys there is no Claude subscription login — AI endpoints are
// disabled and the app serves the saved content read-only.
const AI_ENABLED = !process.env.AI_DISABLED;
const AI_OFF_MSG = 'The AI tutor only runs on the local install (it uses the local Claude subscription). Saved answers remain readable here.';

const app = express();
// 25mb: handwritten ink documents can be large.
app.use(express.json({ limit: '25mb' }));

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOADS_DIR,
    filename: (_req, file, cb) => {
      const safe = file.originalname.replace(/[^\w.-]+/g, '_');
      cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${safe}`);
    },
  }),
  limits: { fileSize: 100 * 1024 * 1024 },
});

// ---------- Auth ----------
// Anyone can create an account; each account has its own notes and ink.
const cleanEmail = (email) => String(email || '').toLowerCase().trim();

app.post('/api/auth/signup', async (req, res) => {
  const { password, name } = req.body || {};
  const email = cleanEmail(req.body?.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email' });
  if (!password || password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  try {
    if (await store.findUserByEmail(email)) {
      return res.status(409).json({ error: 'An account with this email already exists. Sign in instead.' });
    }
    const user = await store.createUser(email, hashPassword(password), String(name || '').trim());
    const token = await createSession(user.id);
    res.json({ token, email: user.email, name: user.name, created: true });
  } catch (err) {
    console.error('signup failed:', err);
    res.status(503).json({ error: 'Account service unavailable, try again shortly' });
  }
});

// Checked against a throwaway hash for unknown emails, so a wrong email and a
// wrong password take the same time to answer.
const DUMMY_HASH = hashPassword(newToken());

app.post('/api/auth/login', async (req, res) => {
  const { password } = req.body || {};
  const email = cleanEmail(req.body?.email);
  if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
  const wait = lockMinutesLeft(email);
  if (wait) {
    return res.status(429).json({
      error: `Too many wrong passwords. Try again in ${wait} min, reset your password, or contact abdallah.melhem93@gmail.com for help.`,
    });
  }
  try {
    const user = await store.findUserByEmail(email);
    const passwordOk = verifyPassword(password, user ? user.password_hash : DUMMY_HASH);
    if (!user || !passwordOk) {
      recordFailure(email);
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    clearFailures(email);
    const token = await createSession(user.id);
    res.json({ token, email: user.email, name: user.name, created: false });
  } catch (err) {
    console.error('login failed:', err);
    res.status(503).json({ error: 'Account service unavailable, try again shortly' });
  }
});

// Reset links last an hour, and a new one is not sent within two minutes of
// the last (stops the mailbox being flooded).
const RESET_TTL_MS = 60 * 60 * 1000;
const RESET_COOLDOWN_MS = 2 * 60 * 1000;
const RESET_REPLY = 'If an account exists for that email, a reset link is on its way. Check your inbox and spam folder.';

// Where the emailed link points: APP_URL when set (set it on a custom domain),
// otherwise the origin this request came in on.
function appOrigin(req) {
  return (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
}

// Always answers the same way, so it cannot tell which emails have accounts.
app.post('/api/auth/forgot', async (req, res) => {
  const email = cleanEmail(req.body?.email);
  if (!email) return res.status(400).json({ error: 'Enter your email' });
  try {
    const user = await store.findUserByEmail(email);
    if (user) {
      const last = await store.latestResetAt(user.id);
      const recent = last && Date.now() - new Date(last).getTime() < RESET_COOLDOWN_MS;
      if (!recent) {
        const token = newToken();
        const now = new Date();
        await store.replaceReset(user.id, hashToken(token), new Date(now.getTime() + RESET_TTL_MS).toISOString(), now.toISOString());
        try {
          await sendResetEmail(user.email, `${appOrigin(req)}/reset-password?token=${token}`);
        } catch (err) {
          console.error('reset email failed:', err);
        }
      }
    }
    res.json({ message: RESET_REPLY });
  } catch (err) {
    console.error('forgot password failed:', err);
    res.status(503).json({ error: 'Account service unavailable, try again shortly' });
  }
});

app.post('/api/auth/reset', async (req, res) => {
  const { password } = req.body || {};
  const token = String(req.body?.token || '');
  if (!password || password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  if (!/^[0-9a-f]{64}$/.test(token)) return res.status(400).json({ error: 'This reset link is invalid or has expired. Request a new one.' });
  try {
    // takeReset deletes the link as it reads it, so it works only once.
    const row = await store.takeReset(hashToken(token));
    if (!row || new Date(row.expires_at).getTime() < Date.now()) {
      return res.status(400).json({ error: 'This reset link is invalid or has expired. Request a new one.' });
    }
    await store.deleteUserResets(row.user_id);
    await store.updatePassword(row.user_id, hashPassword(password));
    // Signs out every device, and lifts any wrong-password lock on the account.
    await store.deleteUserSessions(row.user_id);
    forgetAllSessions();
    const user = await store.findUserById(row.user_id);
    if (user) clearFailures(user.email);
    res.json({ ok: true });
  } catch (err) {
    console.error('reset password failed:', err);
    res.status(503).json({ error: 'Account service unavailable, try again shortly' });
  }
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ ...req.user, firstRun: false });
});

// Tells the login page whether any account exists yet (it then opens on
// "Create account"), and whether the AI tutor runs on this server.
app.get('/api/auth/status', async (_req, res) => {
  let firstRun = false;
  try {
    firstRun = (await store.userCount()) === 0;
  } catch {
    /* store unreachable — the login form reports it on submit */
  }
  res.json({ firstRun, aiEnabled: AI_ENABLED });
});

app.post('/api/auth/logout', requireAuth, async (req, res) => {
  forgetSession(req.token);
  await store.deleteSession(req.token).catch(() => {});
  res.json({ ok: true });
});

// ---------- Glossary (hover definitions) ----------
app.get('/api/glossary', requireAuth, (_req, res) => {
  res.json(GLOSSARY);
});

// ---------- Courses / lessons / pdfs ----------
app.get('/api/courses', requireAuth, (_req, res) => {
  const courses = db.prepare('SELECT * FROM courses ORDER BY position, id').all();
  const counts = db.prepare('SELECT course_id, COUNT(*) AS n FROM lessons GROUP BY course_id').all();
  const byId = Object.fromEntries(counts.map((c) => [c.course_id, c.n]));
  res.json(courses.map((c) => ({ ...c, lessonCount: byId[c.id] || 0 })));
});

app.post('/api/courses', requireAuth, (req, res) => {
  const { title, description = '', teacher = '' } = req.body || {};
  if (!title) return res.status(400).json({ error: 'Title required' });
  const info = db
    .prepare('INSERT INTO courses (title, description, teacher) VALUES (?, ?, ?)')
    .run(title, description, teacher);
  res.json(db.prepare('SELECT * FROM courses WHERE id = ?').get(info.lastInsertRowid));
});

app.get('/api/courses/:id', requireAuth, (req, res) => {
  const course = db.prepare('SELECT * FROM courses WHERE id = ?').get(req.params.id);
  if (!course) return res.status(404).json({ error: 'Course not found' });
  const lessons = db
    .prepare('SELECT * FROM lessons WHERE course_id = ? ORDER BY position, id')
    .all(req.params.id);
  const pdfCounts = db.prepare('SELECT lesson_id, COUNT(*) AS n FROM pdfs GROUP BY lesson_id').all();
  const byId = Object.fromEntries(pdfCounts.map((c) => [c.lesson_id, c.n]));
  res.json({ ...course, lessons: lessons.map((l) => ({ ...l, pdfCount: byId[l.id] || 0 })) });
});

app.post('/api/courses/:id/lessons', requireAuth, (req, res) => {
  const { title, description = '' } = req.body || {};
  if (!title) return res.status(400).json({ error: 'Title required' });
  const course = db.prepare('SELECT id FROM courses WHERE id = ?').get(req.params.id);
  if (!course) return res.status(404).json({ error: 'Course not found' });
  const pos = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM lessons WHERE course_id = ?').get(req.params.id).p;
  const info = db
    .prepare('INSERT INTO lessons (course_id, title, description, position) VALUES (?, ?, ?, ?)')
    .run(req.params.id, title, description, pos);
  res.json(db.prepare('SELECT * FROM lessons WHERE id = ?').get(info.lastInsertRowid));
});

app.get('/api/lessons/:id', requireAuth, (req, res) => {
  const lesson = db.prepare('SELECT * FROM lessons WHERE id = ?').get(req.params.id);
  if (!lesson) return res.status(404).json({ error: 'Lesson not found' });
  const course = db.prepare('SELECT * FROM courses WHERE id = ?').get(lesson.course_id);
  const pdfs = db
    .prepare('SELECT id, lesson_id, title, teacher, position, created_at FROM pdfs WHERE lesson_id = ? ORDER BY position, id')
    .all(req.params.id);
  res.json({ ...lesson, course, pdfs });
});

app.post('/api/lessons/:id/pdfs', requireAuth, upload.single('file'), (req, res) => {
  const lesson = db.prepare('SELECT * FROM lessons WHERE id = ?').get(req.params.id);
  if (!lesson) return res.status(404).json({ error: 'Lesson not found' });
  if (!req.file) return res.status(400).json({ error: 'PDF file required (field name: file)' });
  const title = req.body.title || req.file.originalname.replace(/\.pdf$/i, '');
  const teacher = req.body.teacher || '';
  const pos = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM pdfs WHERE lesson_id = ?').get(req.params.id).p;
  const info = db
    .prepare("INSERT INTO pdfs (lesson_id, title, teacher, filename, position, status) VALUES (?, ?, ?, ?, ?, 'processing')")
    .run(req.params.id, title, teacher, req.file.filename, pos);
  const pdfId = info.lastInsertRowid;
  // Decompose + transcribe in the background; the viewer polls for progress.
  if (AI_ENABLED) {
    setImmediate(() => ingestPdf(pdfId).catch((err) => console.error('ingest failed:', err.message)));
  } else {
    db.prepare("UPDATE pdfs SET status = 'ready' WHERE id = ?").run(pdfId);
  }
  res.json(db.prepare('SELECT * FROM pdfs WHERE id = ?').get(pdfId));
});

app.post('/api/pdfs/:id/ingest', requireAuth, (req, res) => {
  const pdf = db.prepare('SELECT * FROM pdfs WHERE id = ?').get(req.params.id);
  if (!pdf) return res.status(404).json({ error: 'PDF not found' });
  if (pdf.status === 'processing') return res.status(409).json({ error: 'Already processing' });
  db.prepare('DELETE FROM sections WHERE pdf_id = ?').run(pdf.id);
  setImmediate(() => ingestPdf(pdf.id).catch((err) => console.error('ingest failed:', err.message)));
  res.json({ ok: true });
});

// ---------- PDF viewing + sections ----------
app.get('/api/pdfs/:id', requireAuth, (req, res) => {
  const pdf = db.prepare('SELECT * FROM pdfs WHERE id = ?').get(req.params.id);
  if (!pdf) return res.status(404).json({ error: 'PDF not found' });
  const lesson = db.prepare('SELECT * FROM lessons WHERE id = ?').get(pdf.lesson_id);
  const course = db.prepare('SELECT * FROM courses WHERE id = ?').get(lesson.course_id);
  const sections = db
    .prepare('SELECT * FROM sections WHERE pdf_id = ? ORDER BY position, id')
    .all(req.params.id);
  const counts = db
    .prepare('SELECT section_id, COUNT(*) AS n FROM messages WHERE section_id IN (SELECT id FROM sections WHERE pdf_id = ?) GROUP BY section_id')
    .all(req.params.id);
  const countById = Object.fromEntries(counts.map((c) => [c.section_id, c.n]));
  res.json({ ...pdf, lesson, course, aiEnabled: AI_ENABLED, sections: sections.map((s) => ({ ...s, messageCount: countById[s.id] || 0 })) });
});

app.get('/api/pdfs/:id/file', requireAuth, (req, res) => {
  const pdf = db.prepare('SELECT filename FROM pdfs WHERE id = ?').get(req.params.id);
  if (!pdf) return res.status(404).json({ error: 'PDF not found' });
  const filePath = path.join(UPLOADS_DIR, pdf.filename);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File missing on disk' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'inline');
  fs.createReadStream(filePath).pipe(res);
});

app.post('/api/pdfs/:id/sections', requireAuth, (req, res) => {
  const pdf = db.prepare('SELECT * FROM pdfs WHERE id = ?').get(req.params.id);
  if (!pdf) return res.status(404).json({ error: 'PDF not found' });
  const { title, page_start = null, page_end = null, content_text = '' } = req.body || {};
  if (!title) return res.status(400).json({ error: 'Title required' });
  const pos = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM sections WHERE pdf_id = ?').get(req.params.id).p;
  const info = db
    .prepare('INSERT INTO sections (pdf_id, title, page_start, page_end, content_text, position) VALUES (?, ?, ?, ?, ?, ?)')
    .run(req.params.id, title, page_start, page_end, content_text, pos);
  res.json(db.prepare('SELECT * FROM sections WHERE id = ?').get(info.lastInsertRowid));
});

// ---------- AI: explanation + per-section chat ----------
function sectionContext(sectionId) {
  const section = db.prepare('SELECT * FROM sections WHERE id = ?').get(sectionId);
  if (!section) return null;
  const pdf = db.prepare('SELECT * FROM pdfs WHERE id = ?').get(section.pdf_id);
  const lesson = db.prepare('SELECT * FROM lessons WHERE id = ?').get(pdf.lesson_id);
  const course = db.prepare('SELECT * FROM courses WHERE id = ?').get(lesson.course_id);
  return { section, pdf, lesson, course };
}

// Marker flag for the "Shortcut" reading mode.
app.post('/api/sections/:id/highlight', requireAuth, (req, res) => {
  const section = db.prepare('SELECT id FROM sections WHERE id = ?').get(req.params.id);
  if (!section) return res.status(404).json({ error: 'Section not found' });
  const on = req.body?.highlight ? 1 : 0;
  db.prepare('UPDATE sections SET highlight = ? WHERE id = ?').run(on, section.id);
  res.json({ ok: true, highlight: on });
});

app.get('/api/sections/:id', requireAuth, (req, res) => {
  const ctx = sectionContext(req.params.id);
  if (!ctx) return res.status(404).json({ error: 'Section not found' });
  res.json(ctx.section);
});

app.post('/api/sections/:id/explain', requireAuth, async (req, res) => {
  if (!AI_ENABLED) return res.status(503).json({ error: AI_OFF_MSG });
  const ctx = sectionContext(req.params.id);
  if (!ctx) return res.status(404).json({ error: 'Section not found' });
  const { section, lesson, course } = ctx;
  const { force = false, instructions = '' } = req.body || {};
  if (section.ai_explanation && !force && !instructions) {
    return res.json({ ai_explanation: section.ai_explanation, cached: true });
  }
  try {
    if (section.ai_explanation || instructions) {
      // Rewrite only the explanation, following the student's instructions.
      const explanation = await reExplainBlock({
        courseTitle: course.title,
        lessonTitle: lesson.title,
        block: { kind: section.kind, title: section.title, statement: section.content_text },
        currentExplanation: section.ai_explanation,
        instructions,
      });
      db.prepare('UPDATE sections SET ai_explanation = ? WHERE id = ?').run(explanation, section.id);
      return res.json({ ai_explanation: explanation, cached: false });
    }
    // First-time annotation: explanation + proof/importance + tutor note.
    const ann = await annotateBlock({
      courseTitle: course.title,
      lessonTitle: lesson.title,
      block: { kind: section.kind, title: section.title, statement: section.content_text, proof: section.proof },
      neighbors: '',
    });
    db.prepare('UPDATE sections SET ai_explanation = ?, proof = ?, importance = ?, tutor_note = ? WHERE id = ?').run(
      ann.explanation || null,
      ann.proof,
      ann.importance,
      ann.tutor_note,
      section.id
    );
    res.json({ ...ann, ai_explanation: ann.explanation, cached: false });
  } catch (err) {
    console.error('explain failed:', err);
    res.status(500).json({ error: `AI explanation failed: ${err.message}` });
  }
});

app.get('/api/sections/:id/messages', requireAuth, (req, res) => {
  const ctx = sectionContext(req.params.id);
  if (!ctx) return res.status(404).json({ error: 'Section not found' });
  res.json(db.prepare('SELECT * FROM messages WHERE section_id = ? ORDER BY id').all(req.params.id));
});

app.post('/api/sections/:id/messages', requireAuth, async (req, res) => {
  if (!AI_ENABLED) return res.status(503).json({ error: AI_OFF_MSG });
  const ctx = sectionContext(req.params.id);
  if (!ctx) return res.status(404).json({ error: 'Section not found' });
  const question = (req.body?.content || '').trim();
  if (!question) return res.status(400).json({ error: 'Message content required' });

  const { section, pdf, course } = ctx;
  const history = db.prepare('SELECT role, content FROM messages WHERE section_id = ? ORDER BY id').all(section.id);
  // 'auto' (default) lets the tutor detect short / mid / expanded from the
  // question; the chat's length chips can force one.
  const length = ANSWER_LENGTHS.includes(req.body?.length) ? req.body.length : 'auto';

  const userInfo = db.prepare('INSERT INTO messages (section_id, role, content) VALUES (?, ?, ?)').run(section.id, 'user', question);
  try {
    const answer = await answerQuestion({
      length,
      courseTitle: course.title,
      pdfTitle: pdf.title,
      sectionTitle: section.title,
      contentText: section.content_text,
      aiExplanation: section.ai_explanation,
      proof: section.proof,
      extraExplanation: section.extra_explanation,
      extraExample: section.extra_example,
      refresh: section.refresh,
      history,
      question,
    });
    const aiInfo = db.prepare('INSERT INTO messages (section_id, role, content) VALUES (?, ?, ?)').run(section.id, 'assistant', answer);
    res.json({
      user: db.prepare('SELECT * FROM messages WHERE id = ?').get(userInfo.lastInsertRowid),
      assistant: db.prepare('SELECT * FROM messages WHERE id = ?').get(aiInfo.lastInsertRowid),
    });
  } catch (err) {
    // Roll back the stored question so the chat doesn't keep an unanswered
    // duplicate when the client restores the draft and resends.
    db.prepare('DELETE FROM messages WHERE id = ?').run(userInfo.lastInsertRowid);
    console.error('chat failed:', err);
    res.status(500).json({ error: `AI answer failed: ${err.message}` });
  }
});

// ---------- Handwritten ink: pen layer over a lesson, and its notebook ----------
const INK_KINDS = new Set(['page', 'notes']);

app.get('/api/pdfs/:id/ink/:kind', requireAuth, async (req, res) => {
  if (!INK_KINDS.has(req.params.kind)) return res.status(400).json({ error: 'Unknown ink kind' });
  let row;
  try {
    row = await store.getInk(req.user.id, Number(req.params.id), req.params.kind);
  } catch (err) {
    console.error('ink read failed:', err);
    return res.status(503).json({ error: 'Notes storage unavailable' });
  }
  if (!row) return res.json({ data: null, updated_at: null });
  let data = null;
  try {
    data = JSON.parse(row.data);
  } catch {
    data = null;
  }
  res.json({ data, updated_at: row.updated_at });
});

app.put('/api/pdfs/:id/ink/:kind', requireAuth, async (req, res) => {
  if (!INK_KINDS.has(req.params.kind)) return res.status(400).json({ error: 'Unknown ink kind' });
  const pdf = db.prepare('SELECT id FROM pdfs WHERE id = ?').get(req.params.id);
  if (!pdf) return res.status(404).json({ error: 'PDF not found' });
  const { data, updated_at } = req.body || {};
  if (!data || typeof data !== 'object') return res.status(400).json({ error: 'data object required' });
  const stamp = typeof updated_at === 'string' && updated_at ? updated_at : new Date().toISOString();
  try {
    await store.putInk(req.user.id, pdf.id, req.params.kind, JSON.stringify(data), stamp);
  } catch (err) {
    console.error('ink write failed:', err);
    return res.status(503).json({ error: 'Notes storage unavailable' });
  }
  res.json({ ok: true, updated_at: stamp });
});

// ---------- Per-block notes: a notes page attached to one block ----------
const inkFilled = (data) => (Array.isArray(data.strokes) && data.strokes.length > 0) || !!String(data.text || '').trim();

// Ids of this lesson's blocks where the user has written something.
app.get('/api/pdfs/:id/section-ink', requireAuth, async (req, res) => {
  try {
    res.json({ sectionIds: await store.filledSections(req.user.id, Number(req.params.id)) });
  } catch (err) {
    console.error('section ink list failed:', err);
    res.status(503).json({ error: 'Notes storage unavailable' });
  }
});

app.get('/api/sections/:id/ink', requireAuth, async (req, res) => {
  let row;
  try {
    row = await store.getSectionInk(req.user.id, Number(req.params.id));
  } catch (err) {
    console.error('section ink read failed:', err);
    return res.status(503).json({ error: 'Notes storage unavailable' });
  }
  if (!row) return res.json({ data: null, updated_at: null });
  let data = null;
  try {
    data = JSON.parse(row.data);
  } catch {
    data = null;
  }
  res.json({ data, updated_at: row.updated_at });
});

app.put('/api/sections/:id/ink', requireAuth, async (req, res) => {
  const section = db.prepare('SELECT id, pdf_id FROM sections WHERE id = ?').get(req.params.id);
  if (!section) return res.status(404).json({ error: 'Section not found' });
  const { data, updated_at } = req.body || {};
  if (!data || typeof data !== 'object') return res.status(400).json({ error: 'data object required' });
  const stamp = typeof updated_at === 'string' && updated_at ? updated_at : new Date().toISOString();
  try {
    await store.putSectionInk(req.user.id, section.id, section.pdf_id, JSON.stringify(data), inkFilled(data), stamp);
  } catch (err) {
    console.error('section ink write failed:', err);
    return res.status(503).json({ error: 'Notes storage unavailable' });
  }
  res.json({ ok: true, updated_at: stamp });
});

// ---------- Brain teasers & probability puzzles ----------
// The puzzles are behind a password (sent by the client in X-Teaser-Pass),
// except for the owner's account. Only a salted scrypt hash lives here; set
// TEASER_PASSWORD_HASH to change it (hex of scrypt(password, TEASER_SALT, 32)).
const TEASER_OWNER = 'abdallah.melhem93@gmail.com';
const TEASER_SALT = 'masef-teasers-v1';
const TEASER_HASH = Buffer.from(
  process.env.TEASER_PASSWORD_HASH || 'fecdbf31bfd5f6781595b5e866ccd482312ea3ab9f7bea82f41832e53f7e95e7',
  'hex'
);
const teaserPassCache = new Map();
function teaserPassOk(pass) {
  if (!pass || pass.length > 200) return false;
  if (!teaserPassCache.has(pass)) {
    const h = crypto.scryptSync(pass, TEASER_SALT, 32);
    if (teaserPassCache.size > 100) teaserPassCache.clear();
    teaserPassCache.set(pass, h.length === TEASER_HASH.length && crypto.timingSafeEqual(h, TEASER_HASH));
  }
  return teaserPassCache.get(pass);
}
const teaserUnlocked = (req) => req.user.email === TEASER_OWNER || teaserPassOk(req.get('X-Teaser-Pass'));
function requireTeaserAccess(req, res, next) {
  if (teaserUnlocked(req)) return next();
  res.status(403).json({ error: 'Interview prep is password-protected', locked: true });
}

app.get('/api/teasers/access', requireAuth, (req, res) => {
  res.json({ unlocked: teaserUnlocked(req) });
});

app.post('/api/teasers/unlock', requireAuth, (req, res) => {
  if (!teaserPassOk(String(req.body?.password || ''))) return res.status(403).json({ error: 'Wrong password' });
  res.json({ ok: true });
});

const parseJson = (s, fallback) => {
  try {
    return JSON.parse(s);
  } catch {
    return fallback;
  }
};

// The list (no statements or solutions), with this user's progress.
app.get('/api/teasers', requireAuth, requireTeaserAccess, async (req, res) => {
  const rows = db
    .prepare('SELECT id, slug, section, category, title, difficulty, books, firms, position, illustration IS NOT NULL AS hasIllustration FROM teasers ORDER BY position, id')
    .all();
  let states = [];
  try {
    states = await store.teaserStates(req.user.id);
  } catch (err) {
    console.error('teaser states failed:', err);
  }
  const bySlug = new Map(states.map((s) => [s.slug, s]));
  res.json(
    rows.map((t) => ({
      ...t,
      books: parseJson(t.books, []),
      firms: parseJson(t.firms, []),
      hasIllustration: !!t.hasIllustration,
      completed: !!bySlug.get(t.slug)?.completed,
      hasBoard: !!bySlug.get(t.slug)?.ink_filled,
    }))
  );
});

// Public (it's course content, and <img> can't send the auth header).
app.get('/api/teasers/:slug/illustration.svg', (req, res) => {
  const row = db.prepare('SELECT illustration FROM teasers WHERE slug = ?').get(req.params.slug);
  if (!row?.illustration) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=3600');
  res.type('image/svg+xml').send(row.illustration);
});

app.get('/api/teasers/:slug', requireAuth, requireTeaserAccess, async (req, res) => {
  const t = db.prepare('SELECT * FROM teasers WHERE slug = ?').get(req.params.slug);
  if (!t) return res.status(404).json({ error: 'Teaser not found' });
  let completed = false;
  try {
    completed = !!(await store.teaserStates(req.user.id)).find((s) => s.slug === t.slug)?.completed;
  } catch {
    /* progress unavailable: show as not done */
  }
  const { illustration, ...rest } = t;
  res.json({
    ...rest,
    hasIllustration: !!illustration,
    solutions: parseJson(t.solutions, []),
    followups: parseJson(t.followups, []),
    books: parseJson(t.books, []),
    firms: parseJson(t.firms, []),
    refs: parseJson(t.refs, []),
    completed,
  });
});

app.put('/api/teasers/:slug/completed', requireAuth, requireTeaserAccess, async (req, res) => {
  const t = db.prepare('SELECT slug FROM teasers WHERE slug = ?').get(req.params.slug);
  if (!t) return res.status(404).json({ error: 'Teaser not found' });
  const completed = !!req.body?.completed;
  try {
    await store.setTeaserCompleted(req.user.id, t.slug, completed);
  } catch (err) {
    console.error('teaser progress write failed:', err);
    return res.status(503).json({ error: 'Progress storage unavailable' });
  }
  res.json({ ok: true, completed });
});

app.get('/api/teasers/:slug/ink', requireAuth, requireTeaserAccess, async (req, res) => {
  let row;
  try {
    row = await store.getTeaserInk(req.user.id, req.params.slug);
  } catch (err) {
    console.error('teaser ink read failed:', err);
    return res.status(503).json({ error: 'Notes storage unavailable' });
  }
  if (!row) return res.json({ data: null, updated_at: null });
  res.json({ data: parseJson(row.data, null), updated_at: row.updated_at });
});

app.put('/api/teasers/:slug/ink', requireAuth, requireTeaserAccess, async (req, res) => {
  const t = db.prepare('SELECT slug FROM teasers WHERE slug = ?').get(req.params.slug);
  if (!t) return res.status(404).json({ error: 'Teaser not found' });
  const { data, updated_at } = req.body || {};
  if (!data || typeof data !== 'object') return res.status(400).json({ error: 'data object required' });
  const stamp = typeof updated_at === 'string' && updated_at ? updated_at : new Date().toISOString();
  try {
    await store.putTeaserInk(req.user.id, t.slug, JSON.stringify(data), inkFilled(data), stamp);
  } catch (err) {
    console.error('teaser ink write failed:', err);
    return res.status(503).json({ error: 'Notes storage unavailable' });
  }
  res.json({ ok: true, updated_at: stamp });
});

// ---------- Coding prep: LeetCode problems by finance firm ----------
// Same password as the puzzles. Content is content/coding/coding.json (built
// by scripts/build-coding.js); progress and notes are keyed by problem slug,
// so a problem solved once counts under every firm that asks it.
const CODING = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'content', 'coding', 'coding.json'), 'utf8'));

async function codingStateMap(userId) {
  try {
    return new Map((await store.codingStates(userId)).map((s) => [s.slug, s]));
  } catch (err) {
    console.error('coding states failed:', err);
    return new Map();
  }
}

app.get('/api/coding', requireAuth, requireTeaserAccess, async (req, res) => {
  const states = await codingStateMap(req.user.id);
  const solved = new Set([...states.values()].filter((s) => s.solved).map((s) => s.slug));
  res.json({
    builtAt: CODING.builtAt,
    groups: CODING.groups,
    firms: CODING.firms.map((f) => ({ ...f, solved: CODING.lists[f.slug].filter((i) => solved.has(i.slug)).length })),
    totalProblems: Object.keys(CODING.problems).length,
    solvedProblems: [...solved].filter((s) => CODING.problems[s]).length,
  });
});

app.get('/api/coding/firms/:firm', requireAuth, requireTeaserAccess, async (req, res) => {
  const firm = CODING.firms.find((f) => f.slug === req.params.firm);
  if (!firm) return res.status(404).json({ error: 'Company not found' });
  const states = await codingStateMap(req.user.id);
  res.json({
    ...firm,
    problems: CODING.lists[firm.slug].map((i) => ({
      ...CODING.problems[i.slug],
      ...i,
      solved: !!states.get(i.slug)?.solved,
      notes: states.get(i.slug)?.notes || '',
      askedBy: CODING.firms.filter((f) => f.slug !== firm.slug && CODING.lists[f.slug].some((x) => x.slug === i.slug)).map((f) => f.name),
    })),
  });
});

// Topic view: LeetCode tags grouped into a few families. A problem sits in
// every family one of its tags belongs to; "Others" takes what none claims.
const CODING_TOPICS = [
  { key: 'graph', label: 'Graph', tags: ['Graph Theory', 'Breadth-First Search', 'Depth-First Search', 'Tree', 'Binary Tree', 'Binary Search Tree', 'Union-Find', 'Topological Sort', 'Shortest Path', "Dijkstra's Algorithm", 'Bellman–Ford Algorithm', 'Floyd–Warshall Algorithm', '0-1 BFS', 'A* Search', 'Bidirectional Search', 'Heuristic Search', 'Directed Acyclic Graph', 'Bipartite Graph', 'Graph Coloring', 'Lowest Common Ancestor', 'Binary Lifting', 'Eulerian Circuit', 'Eulerian Path', 'Semi-Eulerian Graph', 'Hamiltonian Path', 'Strongly Connected Component', "Kosaraju's Algorithm", "Tarjan's SCC Algorithm", 'Biconnected Component', 'Bridge (Graph)', 'Articulation Point', 'Flow Network', 'Maximum Flow', 'Edmonds–Karp Algorithm', "Dinic's Algorithm", 'Push-Relabel Algorithm', 'MPM Algorithm', 'Matching (Graph)', 'Maximum Matching', 'Perfect Matching', 'Hungarian Algorithm', 'Successive Shortest Path Algorithm'] },
  { key: 'dp', label: 'Dynamic programming', tags: ['Dynamic Programming', 'Memoization', 'DP on Trees', 'Knapsack Problem', '0-1 Knapsack', 'Complete Knapsack', 'Longest Increasing Subsequence', 'Longest Common Subsequence', 'Bitmask'] },
  { key: 'string', label: 'String', tags: ['String', 'String Matching', 'Trie', 'Rolling Hash', 'Knuth–Morris–Pratt Algorithm', 'Z Algorithm', 'Manacher', 'Boyer–Moore String-Search Algorithm', 'Aho–Corasick Algorithm', 'Suffix Array', 'Suffix Tree', 'Suffix Automaton', 'Lyndon Factorization', 'Lexicographically Minimal String Rotation', 'Bracket Sequences'] },
  { key: 'two-pointers', label: 'Two pointers', tags: ['Two Pointers', 'Sliding Window'] },
  { key: 'divide-conquer', label: 'Divide and conquer', tags: ['Divide and Conquer', 'Binary Search', 'Merge Sort', 'Quicksort', 'Quickselect', 'Ternary Search', 'Meet in the Middle'] },
  { key: 'linked-list', label: 'Linked list', tags: ['Linked List', 'Doubly-Linked List', "Floyd's Cycle Finding Algorithm"] },
  { key: 'others', label: 'Others', tags: [] },
];
{
  const claimed = new Set(CODING_TOPICS.flatMap((t) => t.tags));
  const inTopic = (t, p) => (t.key === 'others' ? !p.topics.some((x) => claimed.has(x)) : p.topics.some((x) => t.tags.includes(x)));
  // Per problem: every firm that asks it, its best score and whether any firm reported it lately.
  const asked = {};
  for (const f of CODING.firms)
    for (const i of CODING.lists[f.slug]) {
      const a = (asked[i.slug] ??= { askedBy: [], score: 0, recent: false, sources: new Set() });
      a.askedBy.push(f.name);
      a.score = Math.max(a.score, i.score);
      a.recent ||= i.recent;
      i.sources.forEach((s) => a.sources.add(s));
    }
  for (const t of CODING_TOPICS) {
    t.slugs = Object.keys(CODING.problems).filter((s) => inTopic(t, CODING.problems[s]) && asked[s]);
    if (t.key === 'others') t.tags = [...new Set(t.slugs.flatMap((s) => CODING.problems[s].topics))];
    // Most-asked first: more firms, then higher frequency score.
    t.slugs.sort((a, b) => asked[b].askedBy.length - asked[a].askedBy.length || asked[b].score - asked[a].score);
  }
  CODING.asked = asked;
}

const topicSubs = (t) => {
  const n = {};
  for (const s of t.slugs) for (const x of CODING.problems[s].topics) if (t.tags.includes(x)) n[x] = (n[x] || 0) + 1;
  return Object.entries(n).sort((a, b) => b[1] - a[1]).map(([tag, count]) => ({ tag, count }));
};

app.get('/api/coding/topics', requireAuth, requireTeaserAccess, async (req, res) => {
  const states = await codingStateMap(req.user.id);
  res.json(
    CODING_TOPICS.map((t) => ({
      key: t.key,
      label: t.label,
      count: t.slugs.length,
      solved: t.slugs.filter((s) => states.get(s)?.solved).length,
      subs: topicSubs(t).slice(0, 4).map((x) => x.tag),
    }))
  );
});

app.get('/api/coding/topics/:topic', requireAuth, requireTeaserAccess, async (req, res) => {
  const t = CODING_TOPICS.find((x) => x.key === req.params.topic);
  if (!t) return res.status(404).json({ error: 'Topic not found' });
  const states = await codingStateMap(req.user.id);
  res.json({
    key: t.key,
    name: t.label,
    subs: topicSubs(t),
    problems: t.slugs.map((slug) => {
      const a = CODING.asked[slug];
      return {
        ...CODING.problems[slug],
        slug,
        score: a.score,
        recent: a.recent,
        sources: [...a.sources],
        askedBy: a.askedBy,
        solved: !!states.get(slug)?.solved,
        notes: states.get(slug)?.notes || '',
      };
    }),
  });
});

const codingProblem = (req, res) => {
  if (CODING.problems[req.params.slug]) return true;
  res.status(404).json({ error: 'Problem not found' });
  return false;
};

app.put('/api/coding/problems/:slug/solved', requireAuth, requireTeaserAccess, async (req, res) => {
  if (!codingProblem(req, res)) return;
  const solved = !!req.body?.solved;
  try {
    await store.setCodingSolved(req.user.id, req.params.slug, solved);
  } catch (err) {
    console.error('coding progress write failed:', err);
    return res.status(503).json({ error: 'Progress storage unavailable' });
  }
  res.json({ ok: true, solved });
});

app.put('/api/coding/problems/:slug/notes', requireAuth, requireTeaserAccess, async (req, res) => {
  if (!codingProblem(req, res)) return;
  const notes = String(req.body?.notes ?? '').slice(0, 20000);
  try {
    await store.setCodingNotes(req.user.id, req.params.slug, notes);
  } catch (err) {
    console.error('coding notes write failed:', err);
    return res.status(503).json({ error: 'Notes storage unavailable' });
  }
  res.json({ ok: true });
});

// ---------- Trading games & mental maths (scores, leaderboards) ----------
app.use('/api/games', gamesRouter(requireAuth, requireTeaserAccess));

// ---------- Static Angular build (production mode) ----------
const CLIENT_DIST = path.join(__dirname, '..', '..', 'client', 'dist', 'client', 'browser');
if (fs.existsSync(CLIENT_DIST)) {
  app.use(express.static(CLIENT_DIST));
  app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile(path.join(CLIENT_DIST, 'index.html')));
}

app.listen(PORT, () => {
  console.log(`MASEF helper server on http://localhost:${PORT}`);
  console.log(fs.existsSync(CLIENT_DIST) ? 'Serving Angular build from client/dist' : 'No client build found — use ng serve for the frontend');
});
