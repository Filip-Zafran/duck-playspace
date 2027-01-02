import 'dotenv/config';
import express from 'express';
import session from 'express-session';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { v4 as uuidv4 } from 'uuid';
import crypto from 'crypto';
import multer from 'multer';
import XLSX from 'xlsx';
import { initializeDatabase, getPool } from './db.js';
import { PostgresSessionStore } from './postgres-session-store.js';
import { parseEventUpload } from './event-import.js';
import { QUIZ_ID, quizData } from './quiz-seed.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const app = express();
const upload = multer({ storage: multer.memoryStorage() });
const PORT = process.env.PORT || 3000;
const isProduction = process.env.NODE_ENV === 'production' || process.env.RENDER === 'true';
const sessionSecret = process.env.SESSION_SECRET || (isProduction ? '' : 'local-development-session-secret');
const adminPassword = process.env.ADMIN_PASSWORD || (isProduction ? '' : 'duck');

if (isProduction && (sessionSecret.length < 32 || adminPassword.length < 16)) {
  throw new Error('Production requires SESSION_SECRET (32+ characters) and ADMIN_PASSWORD (16+ characters) environment variables');
}

if (process.env.RENDER === 'true') {
  app.set('trust proxy', 1);
}

app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use(express.static('public'));

app.use(session({
  secret: sessionSecret,
  store: new PostgresSessionStore({ ttlMs: 3600000 }),
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 3600000,
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax'
  }
}));

// Auth middleware
function requireAuth(req, res, next) {
  if (!req.session.authenticated) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

function safeEqualSecret(actual, expected) {
  if (!actual || !expected) return false;
  const left = Buffer.from(String(actual));
  const right = Buffer.from(String(expected));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function encryptEmailPayload(value, secret) {
  const key = crypto.createHash('sha256').update(secret).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map(part => part.toString('base64url')).join('.');
}

function decryptEmailPayload(value, secret) {
  const [ivText, tagText, encryptedText] = value.split('.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', crypto.createHash('sha256').update(secret).digest(), Buffer.from(ivText, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(encryptedText, 'base64url')), decipher.final()]).toString('utf8'));
}

function renderEmailText(value, variables) {
  return String(value).replace(/{{\s*([A-Za-z][A-Za-z0-9]*)\s*}}/g, (match, key) => variables[key] ?? match);
}

async function buildEmailEvent(client, { run, invitation, emailType, token, recipient, extra = {}, eventKey, baseOrigin = process.env.PUBLIC_BASE_URL || 'http://localhost:3000' }) {
  const existing = await client.query('SELECT id FROM meetup_email_outbox WHERE event_key = $1', [eventKey]);
  if (existing.rowCount) return null;
  const templateResult = await client.query(`
    SELECT version, subject, body_text FROM meetup_email_templates
    WHERE email_type = $1 AND status = 'approved' ORDER BY version DESC LIMIT 1
  `, [emailType]);
  if (!templateResult.rowCount) return null;
  const template = templateResult.rows[0];
  const baseUrl = `${baseOrigin.replace(/\/$/, '')}/meetup-response?token=${encodeURIComponent(token)}`;
  let selectedDateTime = extra.selectedDateTime;
  const fixedSlotId = extra.fixedSlotId ?? invitation.fixed_slot_id;
  if (emailType === 'email3' && fixedSlotId && !selectedDateTime) {
    const slot = await client.query('SELECT slot_at FROM meetup_run_time_slots WHERE id = $1 AND run_id = $2', [fixedSlotId, run.id]);
    selectedDateTime = slot.rows[0]?.slot_at?.toISOString?.() || String(slot.rows[0]?.slot_at || '');
  }
  const variables = {
    participantEmail: recipient, runName: run.name, emailType,
    responseUrl: baseUrl, declineUrl: `${baseUrl}&action=decline`, acceptUrl: `${baseUrl}&action=accept`,
    unsubscribeUrl: baseUrl, fixedSlotId: fixedSlotId || '', selectedDateTime: selectedDateTime || '', ...extra
  };
  const eventId = uuidv4();
  const payload = {
    eventId, eventKey, runId: run.id, invitationId: invitation.id, emailType,
    templateVersion: template.version, recipient,
    subject: renderEmailText(template.subject, variables), bodyText: renderEmailText(template.body_text, variables),
    links: { response: variables.responseUrl, decline: variables.declineUrl, accept: variables.acceptUrl, unsubscribe: variables.unsubscribeUrl },
    ...extra
  };
  await client.query(`
    INSERT INTO meetup_email_outbox (id, event_key, run_id, invitation_id, email_type, recipient, template_version, encrypted_payload)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (event_key) DO NOTHING
  `, [eventId, eventKey, run.id, invitation.id, emailType, recipient, template.version, encryptEmailPayload(payload, process.env.MAKE_EMAIL_WEBHOOK_SECRET || sessionSecret)]);
  return payload;
}

async function dispatchMakeEmailEvents(events) {
  const webhookUrl = process.env.MAKE_EMAIL_WEBHOOK_URL;
  const webhookSecret = process.env.MAKE_EMAIL_WEBHOOK_SECRET;
  if (!webhookUrl || !webhookSecret) return { accepted: 0, failed: events.length, reason: 'Make email delivery is not configured.' };
  let accepted = 0;
  let failed = 0;
  for (const payload of events) {
    await getPool().query("UPDATE meetup_email_outbox SET status = 'sending', attempt_count = attempt_count + 1, updated_at = NOW() WHERE id = $1 AND status = 'queued'", [payload.eventId]);
    const body = JSON.stringify(payload);
    const signature = crypto.createHmac('sha256', webhookSecret).update(body).digest('hex');
    try {
      const response = await fetch(webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${webhookSecret}`, 'x-duck-event-signature': signature }, body, signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`Make webhook responded with HTTP ${response.status}`);
      accepted++;
    } catch (error) {
      failed++;
      await getPool().query("UPDATE meetup_email_outbox SET status = 'failed', last_error = $2, updated_at = NOW() WHERE id = $1", [payload.eventId, String(error.message).slice(0, 1000)]).catch(() => {});
    }
  }
  return { accepted, failed };
}

function normalizedField(record, names) {
  const wanted = names.map(name => name.trim().toLowerCase());
  const key = Object.keys(record || {}).find(candidate => wanted.includes(candidate.trim().toLowerCase()));
  return key ? String(record[key] ?? '').trim() : '';
}

function venueCategory(value) {
  const text = String(value || '').toLowerCase();
  if (/bould|climb/.test(text)) return 'bouldering';
  if (/caf[eé]|coffee/.test(text)) return 'cafe';
  if (/park|outdoor/.test(text)) return 'park';
  if (/bar|pub/.test(text)) return 'bar';
  return '';
}

function parseMatchingIntentions(raw) {
  const value = String(raw || '').toLowerCase();
  const labels = [
    ['Long-term relationship', /long[\s-]*term/],
    ['Casual dating', /casual/],
    ['Friends / social', /friends?\s*(?:\/|and|&)\s*social|social\s*(?:\/|and|&)\s*friends?/]
  ];
  return labels.filter(([, pattern]) => pattern.test(value)).map(([label]) => label).sort();
}

function parseMatchingStyle(raw) {
  const value = String(raw || '').toLowerCase();
  if (/open to both|both/.test(value)) return new Set(['mono', 'poly_enm']);
  const styles = new Set();
  if (/monogam|\bmono\b/.test(value)) styles.add('mono');
  if (/poly|enm|ethical non.?monog/.test(value)) styles.add('poly_enm');
  return styles;
}

function inferMatchingOrientation(person) {
  const gender = normalizedField(person, ['Gender']).toLowerCase();
  const attraction = normalizedField(person, ['Attracted To']).toLowerCase();
  if (!gender || !attraction) return null;
  const targets = new Set();
  if (/\bmen?\b|\bmales?\b/.test(attraction)) targets.add('man');
  if (/\bwomen?\b|\bfemales?\b/.test(attraction)) targets.add('woman');
  if (/non[ -]?binary|\bother\b|\ball genders\b|\beveryone\b/.test(attraction)) targets.add('other');
  if (!targets.size) return null;
  if (/non[ -]?binary|\bdiverse\b|\bother\b/.test(gender)) return 'queer';
  if (/^man$|^male$/.test(gender)) {
    if (targets.size === 1 && targets.has('woman')) return 'straight';
    if (targets.has('man') || targets.has('other') || targets.size > 1) return 'queer';
  }
  if (/^woman$|^female$/.test(gender)) {
    if (targets.size === 1 && targets.has('man')) return 'straight';
    if (targets.has('woman') || targets.has('other') || targets.size > 1) return 'queer';
  }
  return null;
}

function matchingProfile(data, rowId, run) {
  const age = Number.parseInt(normalizedField(data, ['Age']), 10);
  const min = Number.parseInt(normalizedField(data, ['Preferred Age Min', 'Age Preference Min']), 10);
  const max = Number.parseInt(normalizedField(data, ['Preferred Age Max', 'Age Preference Max']), 10);
  const genderRaw = normalizedField(data, ['Gender']).toLowerCase();
  const gender = /^(man|male)$/.test(genderRaw) ? 'man' : /^(woman|female)$/.test(genderRaw) ? 'woman' : 'other';
  const email = normalizedField(data, ['Email']).toLowerCase();
  const intentions = parseMatchingIntentions(normalizedField(data, ['What are you looking for?', 'Main Intention', 'Intention']));
  const styleSet = parseMatchingStyle(normalizedField(data, ['Relationship Style']));
  const ageValid = Number.isInteger(age) && Number.isInteger(min) && Number.isInteger(max) && min <= max;
  return {
    id: rowId, email, data, age, min: min - 4, max: max + 4, ageValid, gender, intentions,
    orientation: inferMatchingOrientation(data),
    baseEligible: ageValid && styleSet.has(run.relationship_style) &&
      JSON.stringify(intentions) === JSON.stringify(run.intention_set || []) &&
      inferMatchingOrientation(data) === run.group_type
  };
}

function agesMutuallyCompatible(a, b) {
  return a.age >= b.min && a.age <= b.max && b.age >= a.min && b.age <= a.max;
}

function findInitialMatchingGroup(candidates, groupType, conflictPairs = new Set()) {
  const target = 8;
  const chosen = [];
  let visited = 0;
  const maxVisited = 250000;
  function canAdd(candidate) {
    if (groupType === 'straight') {
      const men = chosen.filter(person => person.gender === 'man').length;
      const women = chosen.filter(person => person.gender === 'woman').length;
      if (candidate.gender === 'other' || (candidate.gender === 'man' && men >= 4) || (candidate.gender === 'woman' && women >= 4)) return false;
    }
    return chosen.every(person => agesMutuallyCompatible(person, candidate) &&
      !conflictPairs.has([person.email, candidate.email].sort().join('|')));
  }
  function search(start) {
    visited++;
    if (visited > maxVisited) return null;
    if (chosen.length === target) {
      if (groupType !== 'straight') return [...chosen];
      const men = chosen.filter(person => person.gender === 'man').length;
      const women = chosen.filter(person => person.gender === 'woman').length;
      return men === 4 && women === 4 ? [...chosen] : null;
    }
    const needed = target - chosen.length;
    if (candidates.length - start < needed) return null;
    if (groupType === 'straight') {
      const menNow = chosen.filter(person => person.gender === 'man').length;
      const womenNow = chosen.filter(person => person.gender === 'woman').length;
      const remaining = candidates.slice(start);
      if (menNow + remaining.filter(person => person.gender === 'man').length < 4 ||
          womenNow + remaining.filter(person => person.gender === 'woman').length < 4) return null;
    }
    for (let index = start; index <= candidates.length - needed; index++) {
      const candidate = candidates[index];
      if (!canAdd(candidate)) continue;
      chosen.push(candidate);
      const result = search(index + 1);
      if (result) return result;
      chosen.pop();
      if (visited > maxVisited) break;
    }
    return null;
  }
  const group = search(0);
  return { group, searchLimitReached: visited > maxVisited };
}

// Keep-alive ping endpoint (prevents Render.com free tier spin-down)
app.get('/ping', (req, res) => {
  res.json({ status: 'alive', timestamp: new Date().toISOString() });
});

// ===== Original Auth Routes =====

app.get('/', (req, res) => {
  if (req.session.authenticated) {
    res.redirect('/home');
  } else {
    res.sendFile(path.join(__dirname, 'public', 'login.html'));
  }
});

app.post('/login', (req, res) => {
  const { password } = req.body;

  if (typeof password === 'string' && password === adminPassword) {
    req.session.authenticated = true;
    res.json({ success: true });
  } else {
    res.json({ success: false, message: 'Incorrect password' });
  }
});

app.get('/home', (req, res) => {
  if (!req.session.authenticated) {
    res.redirect('/');
  } else {
    res.sendFile(path.join(__dirname, 'public', 'home.html'));
  }
});

app.post('/logout', (req, res) => {
  req.session.destroy((err) => {
    if (err) {
      res.json({ success: false });
    } else {
      res.json({ success: true });
    }
  });
});

// ===== Poll Pages =====

app.get('/poll', (req, res) => {
  const { admin } = req.query;
  if (admin) {
    // Admin dashboard with token
    res.sendFile(path.join(__dirname, 'public', 'poll.html'));
  } else if (req.session.authenticated) {
    // Regular authenticated user accessing admin
    res.sendFile(path.join(__dirname, 'public', 'poll.html'));
  } else {
    res.redirect('/');
  }
});

app.get('/poll-vote', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'poll-vote.html'));
});

app.get('/ctrl-alt-date-response', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'ctrl-alt-date-response.html'));
});

app.get('/ctrl-alt-date-admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'ctrl-alt-date-admin.html'));
});

// Create personal YES/NO links for a Ctrl + Alt + Date email campaign.
app.post('/api/ctrl-alt-date/campaigns', requireAuth, async (req, res) => {
  const title = String(req.body?.title || 'Ctrl + Alt + Date RSVP').trim().slice(0, 255);
  const invitees = req.body?.invitees;
  if (!Array.isArray(invitees) || !invitees.length || invitees.length > 1000) {
    return res.status(400).json({ error: 'Add between 1 and 1,000 invitees.' });
  }
  const cleanInvitees = invitees.map(person => ({
    email: String(person?.email || '').trim().toLowerCase(),
    name: String(person?.name || '').trim().slice(0, 255)
  }));
  if (cleanInvitees.some(person => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(person.email))) {
    return res.status(400).json({ error: 'Every invitee needs a valid email address.' });
  }
  if (new Set(cleanInvitees.map(person => person.email)).size !== cleanInvitees.length) {
    return res.status(400).json({ error: 'Remove duplicate email addresses before creating the campaign.' });
  }
  const campaignId = uuidv4();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO ctrl_alt_date_campaigns (id, title) VALUES ($1, $2)', [campaignId, title]);
    for (const person of cleanInvitees) {
      await client.query(`INSERT INTO ctrl_alt_date_invitees (campaign_id, email, name, access_token)
        VALUES ($1, $2, $3, $4)`, [campaignId, person.email, person.name || null, crypto.randomBytes(24).toString('hex')]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  const rows = await getPool().query('SELECT name, email, access_token FROM ctrl_alt_date_invitees WHERE campaign_id = $1 ORDER BY LOWER(name), LOWER(email)', [campaignId]);
  const origin = `${req.protocol}://${req.get('host')}`;
  res.json({
    id: campaignId,
    title,
    invitees: rows.rows.map(person => {
      const base = `${origin}/ctrl-alt-date-response?token=${encodeURIComponent(person.access_token)}`;
      return { name: person.name || '', email: person.email, yes_url: `${base}&choice=yes`, no_url: `${base}&choice=no` };
    }),
    tracking_url: `${origin}/ctrl-alt-date-admin?campaign=${encodeURIComponent(campaignId)}`
  });
});

app.post('/api/ctrl-alt-date/campaigns/upload', requireAuth, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Choose the invitee spreadsheet first.' });
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const records = XLSX.utils.sheet_to_json(sheet, { defval: '' });
    const header = Object.keys(records[0] || {});
    const emailKey = header.find(key => ['email', 'e-mail', 'email address'].includes(key.trim().toLowerCase()));
    const nameKey = header.find(key => ['name', 'participant name', 'first name'].includes(key.trim().toLowerCase()));
    if (!emailKey) return res.status(400).json({ error: 'The first worksheet needs an Email column.' });
    const invitees = records.map(row => ({ email: String(row[emailKey] || '').trim().toLowerCase(), name: String(nameKey ? row[nameKey] : '').trim() })).filter(person => person.email);
    const invalid = invitees.filter(person => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(person.email));
    if (!invitees.length || invitees.length > 1000 || invalid.length) return res.status(400).json({ error: 'The spreadsheet needs 1 to 1,000 invitees with valid email addresses.' });
    if (new Set(invitees.map(person => person.email)).size !== invitees.length) return res.status(400).json({ error: 'The spreadsheet has duplicate email addresses.' });
    const title = String(req.body?.title || 'Ctrl + Alt + Date RSVP').trim().slice(0, 255);
    const campaignId = uuidv4();
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('INSERT INTO ctrl_alt_date_campaigns (id, title) VALUES ($1, $2)', [campaignId, title]);
      for (const person of invitees) await client.query(`INSERT INTO ctrl_alt_date_invitees (campaign_id, email, name, access_token)
        VALUES ($1, $2, $3, $4)`, [campaignId, person.email, person.name || null, crypto.randomBytes(24).toString('hex')]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
    const rows = await getPool().query('SELECT name, email, access_token FROM ctrl_alt_date_invitees WHERE campaign_id = $1 ORDER BY LOWER(name), LOWER(email)', [campaignId]);
    const origin = `${req.protocol}://${req.get('host')}`;
    res.json({ id: campaignId, invitees: rows.rows.map(person => {
      const base = `${origin}/ctrl-alt-date-response?token=${encodeURIComponent(person.access_token)}`;
      return { name: person.name || '', email: person.email, yes_url: `${base}&choice=yes`, no_url: `${base}&choice=no` };
    }), tracking_url: `${origin}/ctrl-alt-date-admin?campaign=${encodeURIComponent(campaignId)}` });
  } catch (error) {
    console.error('Could not create Ctrl + Alt + Date campaign from spreadsheet:', error);
    res.status(400).json({ error: 'Could not read the spreadsheet. Use the first sheet with Name and Email columns.' });
  }
});

app.get('/api/ctrl-alt-date/campaigns/:id/tracking', requireAuth, async (req, res) => {
  const result = await getPool().query(`SELECT name, email, response, responded_at
    FROM ctrl_alt_date_invitees WHERE campaign_id = $1 ORDER BY LOWER(name), LOWER(email)`, [req.params.id]);
  if (!result.rows.length) {
    const campaign = await getPool().query('SELECT id FROM ctrl_alt_date_campaigns WHERE id = $1', [req.params.id]);
    if (!campaign.rows.length) return res.status(404).json({ error: 'Campaign not found.' });
  }
  const counts = { yes: 0, no: 0, no_response: 0 };
  for (const person of result.rows) counts[person.response || 'no_response']++;
  res.json({ invitees: result.rows, counts });
});

app.post('/api/ctrl-alt-date/respond', async (req, res) => {
  const token = String(req.body?.token || '');
  const choice = String(req.body?.choice || '').toLowerCase();
  if (!/^[a-f0-9]{48}$/.test(token) || !['yes', 'no'].includes(choice)) {
    return res.status(400).json({ error: 'This personal RSVP link is invalid.' });
  }
  const result = await getPool().query(`UPDATE ctrl_alt_date_invitees
    SET response = $2, responded_at = NOW()
    WHERE access_token = $1
    RETURNING name`, [token, choice]);
  if (!result.rows.length) return res.status(404).json({ error: 'This personal RSVP link is invalid.' });
  res.json({ saved: true, name: result.rows[0].name || '' });
});

app.get('/are-you-free', (req, res) => {
  if (!req.session.authenticated) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'are-you-free.html'));
});

app.get('/are-you-free-vote', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'are-you-free-vote.html'));
});

app.get('/poll-results', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'poll-results.html'));
});

app.get('/feedback', (req, res) => {
  if (!req.session.authenticated) {
    res.redirect('/');
  } else {
    res.sendFile(path.join(__dirname, 'public', 'feedback.html'));
  }
});

app.get('/feedback-response', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'feedback-response.html'));
});

app.get('/feedback-results', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'feedback-results.html'));
});

app.get('/upload-data', (req, res) => {
  if (!req.session.authenticated) {
    res.redirect('/');
  } else {
    res.sendFile(path.join(__dirname, 'public', 'upload-data.html'));
  }
});

app.get('/dashboard', (req, res) => {
  if (!req.session.authenticated) {
    res.redirect('/');
  } else {
    res.sendFile(path.join(__dirname, 'public', 'dashboard.html'));
  }
});

app.get('/data-filters', (req, res) => {
  if (!req.session.authenticated) {
    res.redirect('/');
  } else {
    res.sendFile(path.join(__dirname, 'public', 'data-filters.html'));
  }
});

app.get('/groups', (req, res) => {
  if (!req.session.authenticated) {
    res.redirect('/');
  } else {
    res.sendFile(path.join(__dirname, 'public', 'groups.html'));
  }
});

app.get('/events', (req, res) => {
  if (!req.session.authenticated) {
    res.redirect('/');
  } else {
    res.sendFile(path.join(__dirname, 'public', 'events.html'));
  }
});

app.get('/meetup-runs', (req, res) => {
  if (!req.session.authenticated) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'meetup-runs.html'));
});

app.get('/meetup-response', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'meetup-response.html'));
});

app.get('/meetup-feedback', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'meetup-feedback.html'));
});

app.get('/upload-results', (req, res) => {
  if (!req.session.authenticated) {
    res.redirect('/');
  } else {
    res.sendFile(path.join(__dirname, 'public', 'upload-results.html'));
  }
});

app.get('/dates', (req, res) => {
  // Redirect old /dates route to /events
  res.redirect('/events');
});

app.get('/communication', (req, res) => {
  if (!req.session.authenticated) {
    res.redirect('/');
  } else {
    res.sendFile(path.join(__dirname, 'public', 'communication.html'));
  }
});

app.get('/quiz', (req, res) => {
  if (!req.session.authenticated) {
    res.redirect('/');
  } else {
    res.sendFile(path.join(__dirname, 'public', 'quiz.html'));
  }
});

app.get('/quiz-public/:quizId', (req, res) => {
  // Public quiz page - no authentication required
  res.sendFile(path.join(__dirname, 'public', 'quiz-public.html'));
});

app.get('/quiz-editor/:quizId', (req, res) => {
  if (!req.session.authenticated) {
    res.redirect('/');
  } else {
    res.sendFile(path.join(__dirname, 'public', 'quiz-editor.html'));
  }
});

app.get('/january-availability', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'january-availability.html'));
});

app.get('/january-availability-admin', requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'january-availability-admin.html'));
});

app.get('/api/january-availability/responses', requireAuth, async (req, res) => {
  try {
    const result = await getPool().query(
      'SELECT respondent_name, respondent_email, availability, submitted_at FROM january_availability ORDER BY submitted_at DESC'
    );
    res.json({ responses: result.rows });
  } catch (error) {
    console.error('Error fetching January availability responses:', error);
    res.status(500).json({ error: 'Could not load availability responses.' });
  }
});

app.post('/api/january-availability', async (req, res) => {
  try {
    const { name, email, availability } = req.body;
    const deadline = new Date('2026-12-15T22:59:59Z'); // 23:59 on 15 December, Europe/Berlin
    if (Date.now() >= deadline.getTime()) {
      return res.status(410).json({ error: 'The availability deadline has passed.' });
    }
    if (typeof name !== 'string' || name.trim().length < 2 || name.trim().length > 120) {
      return res.status(400).json({ error: 'Please enter your name.' });
    }
    if (typeof email !== 'string' || email.trim().length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (!availability || typeof availability !== 'object' || Array.isArray(availability)) {
      return res.status(400).json({ error: 'Please choose at least one time.' });
    }
    const allowed = {
      '2027-01-04': ['18:00–20:00', '19:00–21:00', '20:00–22:00'],
      '2027-01-05': ['18:00–20:00', '19:00–21:00', '20:00–22:00'],
      '2027-01-06': ['18:00–20:00', '19:00–21:00', '20:00–22:00'],
      '2027-01-07': ['18:00–20:00', '19:00–21:00', '20:00–22:00'],
      '2027-01-08': ['18:00–20:00', '19:00–21:00', '20:00–22:00'],
      '2027-01-09': ['10:00–12:00', '12:00–14:00', '14:00–16:00', '16:00–18:00', '18:00–20:00', '20:00–22:00'],
      '2027-01-10': ['10:00–12:00', '12:00–14:00', '14:00–16:00', '16:00–18:00', '18:00–20:00', '20:00–22:00']
    };
    const clean = {};
    for (const [day, slots] of Object.entries(availability)) {
      if (!allowed[day] || !Array.isArray(slots) || !slots.every(slot => allowed[day].includes(slot))) {
        return res.status(400).json({ error: 'Some selected times are invalid.' });
      }
      if (slots.length) clean[day] = [...new Set(slots)];
    }
    if (!Object.keys(clean).length) return res.status(400).json({ error: 'Please choose at least one time.' });

    const pool = getPool();
    const cleanName = name.trim();
    const cleanEmail = email.trim().toLocaleLowerCase('en');
    const respondentKey = cleanEmail;
    await pool.query(`
      INSERT INTO january_availability (respondent_name, respondent_email, respondent_key, availability, submitted_at)
      VALUES ($1, $2, $3, $4::jsonb, NOW())
      ON CONFLICT (respondent_key) DO UPDATE SET
        respondent_name = EXCLUDED.respondent_name,
        respondent_email = EXCLUDED.respondent_email,
        availability = EXCLUDED.availability,
        submitted_at = NOW()
    `, [cleanName, cleanEmail, respondentKey, JSON.stringify(clean)]);
    res.json({ message: 'Your availability has been saved. Thanks!' });
  } catch (error) {
    console.error('Error saving January availability:', error);
    res.status(500).json({ error: 'Could not save your availability. Please try again.' });
  }
});

// ===== File Upload Config =====

// ===== API: Polls =====

app.post('/api/polls', requireAuth, async (req, res) => {
  try {
    const { title, description, duration, expected, location, date1, date2, date3, time1, time2, time3, timer_minutes, about_section, participation_section, important_section, faq_link, faq_title, event_id, invitee_emails } = req.body;

    if (!Array.isArray(invitee_emails) || invitee_emails.length === 0 || !event_id) {
      return res.status(400).json({ error: 'Select an event and at least one invitee so poll responses can be tracked.' });
    }

    // Validate dates
    if (new Date(date1) >= new Date(date2) || new Date(date2) >= new Date(date3)) {
      return res.status(400).json({ error: 'Dates must be in chronological order' });
    }

    const pollId = uuidv4();
    const adminToken = crypto.randomBytes(16).toString('hex');

    let timerEnd = null;
    if (timer_minutes && timer_minutes > 0) {
      timerEnd = new Date(Date.now() + timer_minutes * 60000);
    }

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const eventResult = await client.query('SELECT id FROM events WHERE id = $1 AND is_failed = FALSE', [event_id]);
      if (!eventResult.rows.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Select an existing, active event.' });
      }
      const cleanEmails = [...new Set(invitee_emails.map(email => String(email).trim().toLowerCase()).filter(Boolean))];
      const roster = await client.query(`
        SELECT DISTINCT ON (LOWER(ep.email)) ep.email,
          COALESCE(d.data->>'Name', d.data->>'name', ep.email) AS participant_name
        FROM event_participation ep
        LEFT JOIN imported_data d ON LOWER(COALESCE(d.data->>'Email', d.data->>'email')) = LOWER(ep.email)
        WHERE ep.event_id = $1 AND LOWER(ep.email) = ANY($2::text[])
          AND NOT EXISTS (SELECT 1 FROM participant_invitation_preferences pref
            WHERE LOWER(pref.participant_email) = LOWER(ep.email))
        ORDER BY LOWER(ep.email), d.id
      `, [event_id, cleanEmails]);
      const rosterMap = new Map(roster.rows.map(row => [row.email.toLowerCase(), row]));
      if (cleanEmails.some(email => !rosterMap.has(email))) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Every invitee must be on the selected event roster. Refresh the participant list and try again.' });
      }
      await client.query(
      `INSERT INTO polls (id, admin_token, title, description, duration, expected, location, date1, time1, date2, time2, date3, time3, timer_end, about_section, participation_section, important_section, faq_link, faq_title)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
      [pollId, adminToken, title, description || 'Join us for an exciting event...', duration, expected || 8, location || null,
       date1, time1 || null, date2, time2 || null, date3, time3 || null, timerEnd, about_section || null, participation_section || null, important_section || null, faq_link || null, faq_title || 'Read the FAQs']
      );
      for (const email of cleanEmails) {
        const person = rosterMap.get(email);
        await client.query(`
          INSERT INTO poll_invitees (poll_id, event_id, participant_email, participant_name, access_token)
          VALUES ($1, $2, $3, $4, $5)
        `, [pollId, event_id, person.email, person.participant_name, crypto.randomBytes(24).toString('hex')]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    const origin = `${req.protocol}://${req.get('host')}`;
    const inviteLinks = await pool.query(`
      SELECT participant_name, participant_email, access_token FROM poll_invitees
      WHERE poll_id = $1 ORDER BY LOWER(participant_name), LOWER(participant_email)
    `, [pollId]);
    res.json({
      id: pollId,
      admin_token: adminToken,
      vote_url: `${origin}/poll-vote?token=${pollId}`,
      invitees: invitee_emails.length,
      admin_url: `${origin}/poll?admin=${adminToken}`,
      results_url: `${origin}/poll-results?token=${pollId}`,
      invite_urls: inviteLinks.rows.map(person => ({
        name: person.participant_name,
        email: person.participant_email,
        url: `${origin}/poll-vote?token=${pollId}&invite=${person.access_token}`
      }))
    });
  } catch (error) {
    console.error('Error creating poll:', error);
    res.status(500).json({ error: 'Failed to create poll' });
  }
});

app.get('/api/events/:eventId/poll-invitees', requireAuth, async (req, res) => {
  try {
    const result = await getPool().query(`
      SELECT DISTINCT ON (LOWER(ep.email)) ep.email,
        COALESCE(d.data->>'Name', d.data->>'name', ep.email) AS name
      FROM event_participation ep
      LEFT JOIN imported_data d ON LOWER(COALESCE(d.data->>'Email', d.data->>'email')) = LOWER(ep.email)
      WHERE ep.event_id = $1 AND NOT EXISTS (
        SELECT 1 FROM participant_invitation_preferences pref
        WHERE LOWER(pref.participant_email) = LOWER(ep.email)
      )
      ORDER BY LOWER(ep.email), d.id
    `, [req.params.eventId]);
    res.json(result.rows);
  } catch (error) {
    console.error('Error loading poll invitees:', error);
    res.status(500).json({ error: 'Failed to load event participants' });
  }
});

const areYouFreeFieldLimits = {
  emailSubject: 255, emailPreheader: 500, eyebrow: 160, heading: 255, intro: 2000,
  groupCount: 160, dateRange: 255, instructionsHeading: 255, instructions: 2000,
  weekdayQuickLabel: 120, weekendQuickLabel: 120, clearQuickLabel: 120,
  attendLabel: 120, declineLabel: 120, submitLabel: 120, deadlineLabel: 255,
  emailOpening: 2000, emailClosing: 2000
};

function normalizeAreYouFreeConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('Add the email and availability page fields.'), { status: 400 });
  }
  const fields = {};
  for (const [key, limit] of Object.entries(areYouFreeFieldLimits)) {
    const value = input.fields?.[key];
    if (typeof value !== 'string') throw Object.assign(new Error(`Enter the ${key} field.`), { status: 400 });
    fields[key] = value.trim().slice(0, limit);
  }
  if (!fields.emailSubject || !fields.heading || !fields.attendLabel || !fields.declineLabel || !fields.submitLabel) {
    throw Object.assign(new Error('Subject, heading, and both response button labels are required.'), { status: 400 });
  }
  if (!Array.isArray(input.days) || input.days.length < 1 || input.days.length > 31) {
    throw Object.assign(new Error('Add between 1 and 31 availability days.'), { status: 400 });
  }
  const dayIds = new Set();
  const choiceIds = new Set();
  const days = input.days.map((day, dayIndex) => {
    const id = String(day?.id || `day-${dayIndex + 1}`).trim().slice(0, 20);
    const label = String(day?.label || '').trim().slice(0, 100);
    const date = String(day?.date || '').trim();
    if (!id || dayIds.has(id) || !label || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw Object.assign(new Error(`Availability day ${dayIndex + 1} needs a unique ID, label, and valid date.`), { status: 400 });
    }
    dayIds.add(id);
    if (!Array.isArray(day.slots) || day.slots.length < 1 || day.slots.length > 12) {
      throw Object.assign(new Error(`${label} needs between 1 and 12 time options.`), { status: 400 });
    }
    const slots = day.slots.map((slot, slotIndex) => {
      const slotId = String(slot?.id || `slot-${slotIndex + 1}`).trim().slice(0, 20);
      const slotLabel = String(slot?.label || '').trim().slice(0, 100);
      if (!slotId || !slotLabel || choiceIds.has(`${id}:${slotId}`)) {
        throw Object.assign(new Error(`${label} has an invalid or duplicate time option.`), { status: 400 });
      }
      choiceIds.add(`${id}:${slotId}`);
      return { id: slotId, label: slotLabel };
    });
    return { id, label, date, slots };
  });
  const deadline = String(input.deadline || '').trim();
  const deadlineMs = Date.parse(deadline);
  if (!deadline || !Number.isFinite(deadlineMs)) {
    throw Object.assign(new Error('Choose a valid response deadline.'), { status: 400 });
  }
  return { fields, days, deadline: new Date(deadlineMs).toISOString(), consentRequired: input.consentRequired === true };
}

app.get('/api/are-you-free', requireAuth, async (req, res) => {
  try {
    const result = await getPool().query(`
      SELECT id, title, timer_end, is_closed, created_at, availability_config
      FROM polls WHERE availability_config IS NOT NULL ORDER BY created_at DESC
    `);
    res.json(result.rows.map(row => ({ id: row.id, title: row.title, timer_end: row.timer_end, is_closed: row.is_closed, created_at: row.created_at })));
  } catch (error) {
    console.error('Error listing availability polls:', error);
    res.status(500).json({ error: 'Could not load Are you Free polls.' });
  }
});

app.get('/api/are-you-free/:id', requireAuth, async (req, res) => {
  try {
    const result = await getPool().query(`
      SELECT id, title, timer_end, is_closed, availability_config
      FROM polls WHERE id = $1 AND availability_config IS NOT NULL
    `, [req.params.id]);
    if (!result.rows.length) return res.status(404).json({ error: 'Are you Free poll not found.' });
    const invitees = await getPool().query(`
      SELECT participant_email AS email, participant_name AS name, access_token
      FROM poll_invitees WHERE poll_id = $1 ORDER BY LOWER(participant_name), LOWER(participant_email)
    `, [req.params.id]);
    res.json({ ...result.rows[0], invitees: invitees.rows });
  } catch (error) {
    console.error('Error loading availability poll:', error);
    res.status(500).json({ error: 'Could not load this Are you Free poll.' });
  }
});

app.post('/api/are-you-free', requireAuth, async (req, res) => {
  const eventId = Number(req.body?.eventId);
  const inviteeEmails = Array.isArray(req.body?.inviteeEmails) ? req.body.inviteeEmails : [];
  let config;
  try {
    config = normalizeAreYouFreeConfig(req.body?.config);
    if (!Number.isInteger(eventId) || eventId <= 0) throw Object.assign(new Error('Choose an existing event.'), { status: 400 });
    if (Date.parse(config.deadline) <= Date.now()) throw Object.assign(new Error('The response deadline must be in the future.'), { status: 400 });
    const cleanEmails = [...new Set(inviteeEmails.map(email => String(email).trim().toLowerCase()).filter(Boolean))];
    if (!cleanEmails.length) throw Object.assign(new Error('Select at least one event participant.'), { status: 400 });

    const client = await getPool().connect();
    let pollId;
    let adminToken;
    try {
      await client.query('BEGIN');
      const eventResult = await client.query('SELECT id, name, is_failed FROM events WHERE id = $1 FOR SHARE', [eventId]);
      if (!eventResult.rows.length || eventResult.rows[0].is_failed) {
        throw Object.assign(new Error('Select an existing, active event.'), { status: 400 });
      }
      const roster = await client.query(`
        SELECT DISTINCT ON (LOWER(ep.email)) ep.email,
          COALESCE(d.data->>'Name', d.data->>'name', ep.email) AS participant_name
        FROM event_participation ep
        LEFT JOIN imported_data d ON LOWER(COALESCE(d.data->>'Email', d.data->>'email')) = LOWER(ep.email)
      WHERE ep.event_id = $1 AND LOWER(ep.email) = ANY($2::text[])
        AND NOT EXISTS (SELECT 1 FROM participant_invitation_preferences pref
          WHERE LOWER(pref.participant_email) = LOWER(ep.email))
        ORDER BY LOWER(ep.email), d.id
      `, [eventId, cleanEmails]);
      const rosterMap = new Map(roster.rows.map(row => [row.email.toLowerCase(), row]));
      const missing = cleanEmails.filter(email => !rosterMap.has(email));
      if (missing.length) throw Object.assign(new Error(`These people are not on the selected event roster: ${missing.slice(0, 6).join(', ')}.`), { status: 400 });

      pollId = uuidv4();
      adminToken = crypto.randomBytes(16).toString('hex');
      const allDates = config.days.map(day => day.date);
      const fallbackDates = [...allDates];
      while (fallbackDates.length < 3) fallbackDates.push(fallbackDates[fallbackDates.length - 1]);
      const firstSlots = config.days[0].slots;
      const startTime = label => String(label || '').match(/\b\d{1,2}:\d{2}/)?.[0] || null;
      await client.query(`
        INSERT INTO polls
          (id, admin_token, title, description, duration, expected, date1, time1, date2, time2, date3, time3, timer_end, availability_config)
        VALUES ($1, $2, 'Are you Free', $3, 'Availability poll', $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
      `, [pollId, adminToken, config.fields.intro, cleanEmails.length,
        fallbackDates[0], startTime(firstSlots[0]?.label),
        fallbackDates[1], startTime(config.days[1]?.slots[0]?.label || firstSlots[0]?.label),
        fallbackDates[2], startTime(config.days[2]?.slots[0]?.label || firstSlots[0]?.label),
        config.deadline, JSON.stringify(config)]);
      for (const email of cleanEmails) {
        const person = rosterMap.get(email);
        await client.query(`
          INSERT INTO poll_invitees (poll_id, event_id, participant_email, participant_name, access_token)
          VALUES ($1, $2, $3, $4, $5)
        `, [pollId, eventId, person.email, person.participant_name, crypto.randomBytes(24).toString('hex')]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    const invitees = await getPool().query(`
      SELECT participant_name AS name, participant_email AS email, access_token
      FROM poll_invitees WHERE poll_id = $1 ORDER BY LOWER(participant_name), LOWER(participant_email)
    `, [pollId]);
    const origin = `${req.protocol}://${req.get('host')}`;
    res.status(201).json({
      id: pollId,
      title: 'Are you Free',
      invitees: invitees.rows.map(person => ({
        ...person,
        url: `${origin}/are-you-free-vote?pollId=${pollId}&invite=${person.access_token}`
      }))
    });
  } catch (error) {
    console.error('Error creating Are you Free poll:', error);
    res.status(error.status || 500).json({ error: error.message || 'Could not create the poll.' });
  }
});

app.put('/api/are-you-free/:id', requireAuth, async (req, res) => {
  try {
    const config = normalizeAreYouFreeConfig(req.body?.config);
    const existing = await getPool().query(
      'SELECT availability_config FROM polls WHERE id = $1 AND availability_config IS NOT NULL',
      [req.params.id]
    );
    if (!existing.rows.length) return res.status(404).json({ error: 'Are you Free poll not found.' });
    const responseCount = await getPool().query('SELECT COUNT(*)::int AS count FROM poll_response_history WHERE poll_id = $1', [req.params.id]);
    if (responseCount.rows[0].count > 0 && JSON.stringify(config.days) !== JSON.stringify(existing.rows[0].availability_config.days)) {
      return res.status(409).json({ error: 'People have already answered this poll. Create a new poll to change the date or time options; you can still edit the email wording and deadline.' });
    }
    const result = await getPool().query(`
      UPDATE polls SET availability_config = $2::jsonb, description = $3, timer_end = $4
      WHERE id = $1 AND availability_config IS NOT NULL
      RETURNING id, title, timer_end, is_closed, availability_config
    `, [req.params.id, JSON.stringify(config), config.fields.intro, config.deadline]);
    if (!result.rows.length) return res.status(404).json({ error: 'Are you Free poll not found.' });
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating Are you Free poll:', error);
    res.status(error.status || 500).json({ error: error.message || 'Could not update the poll.' });
  }
});

app.get('/api/are-you-free/:id/public', async (req, res) => {
  try {
    const result = await getPool().query(`
      SELECT p.id, p.title, p.timer_end, p.is_closed, p.availability_config,
        pi.participant_email, pi.participant_name, pi.responded_at,
        EXISTS (SELECT 1 FROM participant_workflow_consent c
          WHERE LOWER(c.participant_email) = LOWER(pi.participant_email)) AS has_workflow_consent,
        EXISTS (SELECT 1 FROM participant_invitation_preferences pref
          WHERE LOWER(pref.participant_email) = LOWER(pi.participant_email)) AS future_invites_unsubscribed,
        COALESCE((SELECT json_agg(v.choice ORDER BY v.choice) FROM votes v
          WHERE v.poll_id = p.id AND LOWER(v.voter_email) = LOWER(pi.participant_email)), '[]'::json) AS choices
      FROM polls p JOIN poll_invitees pi ON pi.poll_id = p.id
      WHERE p.id = $1 AND p.availability_config IS NOT NULL AND pi.access_token = $2
    `, [req.params.id, String(req.query.invite || '')]);
    if (!result.rows.length) return res.status(404).json({ error: 'This personal availability link is invalid.' });
    const poll = result.rows[0];
    res.json({
      id: poll.id, title: poll.title, timer_end: poll.timer_end, is_closed: poll.is_closed,
      config: poll.availability_config,
      invitee: { email: poll.participant_email, name: poll.participant_name, responded_at: poll.responded_at, has_workflow_consent: poll.has_workflow_consent, future_invites_unsubscribed: poll.future_invites_unsubscribed },
      choices: poll.choices || [],
      voting_ended: poll.is_closed || (poll.timer_end && new Date() > new Date(poll.timer_end))
    });
  } catch (error) {
    console.error('Error loading Are you Free response form:', error);
    res.status(500).json({ error: 'Could not load this poll.' });
  }
});

app.post('/api/are-you-free/:id/unsubscribe', async (req, res) => {
  try {
    const invitee = await getPool().query(`
      SELECT pi.participant_email FROM poll_invitees pi
      JOIN polls p ON p.id = pi.poll_id
      WHERE pi.poll_id = $1 AND pi.access_token = $2 AND p.availability_config IS NOT NULL
    `, [req.params.id, String(req.body?.invite || '')]);
    if (!invitee.rows.length) return res.status(403).json({ error: 'This personal availability link is invalid.' });
    const email = invitee.rows[0].participant_email.trim().toLowerCase();
    const inserted = await getPool().query(`
      INSERT INTO participant_invitation_preferences (participant_email, source_poll_id)
      VALUES ($1, $2)
      ON CONFLICT (participant_email) DO NOTHING
      RETURNING future_invites_unsubscribed_at
    `, [email, req.params.id]);
    if (inserted.rows.length) {
      await getPool().query(
        'INSERT INTO poll_invitee_actions (poll_id, participant_email, action_key) VALUES ($1, $2, $3)',
        [req.params.id, email, 'future_invites_unsubscribed']
      );
    }
    const status = inserted.rows[0] || (await getPool().query(
      'SELECT future_invites_unsubscribed_at FROM participant_invitation_preferences WHERE LOWER(participant_email) = LOWER($1)',
      [email]
    )).rows[0];
    res.json({ unsubscribed: true, unsubscribed_at: status.future_invites_unsubscribed_at });
  } catch (error) {
    console.error('Error unsubscribing participant from future meetup invitations:', error);
    res.status(500).json({ error: 'Could not update invitation preferences.' });
  }
});

app.post('/api/are-you-free/:id/click', async (req, res) => {
  try {
    const { invite, action_key } = req.body || {};
    if (typeof action_key !== 'string' || !action_key || action_key.length > 120) {
      return res.status(400).json({ error: 'Invalid poll action.' });
    }
    const invitee = await getPool().query(`
      SELECT pi.participant_email, p.timer_end, p.is_closed, p.availability_config
      FROM poll_invitees pi JOIN polls p ON p.id = pi.poll_id
      WHERE pi.poll_id = $1 AND pi.access_token = $2 AND p.availability_config IS NOT NULL
    `, [req.params.id, String(invite || '')]);
    if (!invitee.rows.length) return res.status(404).json({ error: 'This personal availability link is invalid.' });
    const poll = invitee.rows[0];
    if (poll.is_closed || (poll.timer_end && new Date() > new Date(poll.timer_end))) {
      return res.status(410).json({ error: 'The response deadline has passed.' });
    }
    const validChoiceKeys = new Set((poll.availability_config.days || []).flatMap(day => day.slots.map(slot => `${day.id}:${slot.id}`)));
    const fixedActions = new Set(['email_pick_dates_clicked', 'email_cant_attend_clicked', 'page_cant_attend_clicked', 'quick_select_weekdays', 'quick_select_weekends']);
    const selectedChoice = action_key.match(/^(?:selected|unselected):(.+)$/)?.[1];
    if (!fixedActions.has(action_key) && !validChoiceKeys.has(selectedChoice)) {
      return res.status(400).json({ error: 'This poll action is not available.' });
    }
    await getPool().query(
      'INSERT INTO poll_invitee_actions (poll_id, participant_email, action_key) VALUES ($1, $2, $3)',
      [req.params.id, invitee.rows[0].participant_email, action_key]
    );
    res.json({ saved: true });
  } catch (error) {
    console.error('Error recording availability poll click:', error);
    res.status(500).json({ error: 'Could not record this click.' });
  }
});

app.post('/api/are-you-free/:id/respond', async (req, res) => {
  try {
    const { invite, choices, consentAccepted } = req.body || {};
    if (!Array.isArray(choices) || !choices.length || choices.some(choice => typeof choice !== 'string')) {
      return res.status(400).json({ error: 'Choose at least one time, or choose that you cannot attend.' });
    }
    const pool = getPool();
    const pollResult = await pool.query(`
      SELECT id, timer_end, is_closed, availability_config FROM polls
      WHERE id = $1 AND availability_config IS NOT NULL
    `, [req.params.id]);
    if (!pollResult.rows.length) return res.status(404).json({ error: 'Are you Free poll not found.' });
    const poll = pollResult.rows[0];
    if (poll.is_closed || (poll.timer_end && new Date() > new Date(poll.timer_end))) {
      return res.status(410).json({ error: 'The response deadline has passed.' });
    }
    const validChoices = new Set(poll.availability_config.days.flatMap(day => day.slots.map(slot => `${day.id}:${slot.id}`)));
    if (choices.includes('none') ? choices.length !== 1 : !choices.every(choice => validChoices.has(choice))) {
      return res.status(400).json({ error: 'Your selection contains an invalid option.' });
    }
    if (new Set(choices).size !== choices.length) return res.status(400).json({ error: 'A time option was selected more than once.' });
    const inviteeResult = await pool.query(`
      SELECT participant_email, participant_name FROM poll_invitees
      WHERE poll_id = $1 AND access_token = $2
    `, [req.params.id, String(invite || '')]);
    if (!inviteeResult.rows.length) return res.status(403).json({ error: 'This personal availability link is invalid.' });
    const invitee = inviteeResult.rows[0];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const existingConsent = await client.query(
        'SELECT 1 FROM participant_workflow_consent WHERE LOWER(participant_email) = LOWER($1)',
        [invitee.participant_email]
      );
      const consentRequired = poll.availability_config.consentRequired === true;
      const submittingAvailability = !(choices.length === 1 && choices[0] === 'none');
      if (consentRequired && submittingAvailability && !existingConsent.rows.length && consentAccepted !== true) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Please agree to the participant data and essential event email terms before submitting.' });
      }
      if (consentRequired && submittingAvailability && !existingConsent.rows.length) {
        const consentText = 'I agree to use of my participant data for group matching and event coordination, and to receive essential event emails about this invitation and meetup.';
        await client.query(`
          INSERT INTO participant_workflow_consent
            (participant_email, consent_version, consent_text, source_poll_id)
          VALUES ($1, 'meetup-workflow-v1', $2, $3)
          ON CONFLICT (participant_email) DO NOTHING
        `, [invitee.participant_email.trim().toLowerCase(), consentText, req.params.id]);
      }
      await client.query('DELETE FROM votes WHERE poll_id = $1 AND LOWER(voter_email) = LOWER($2)', [req.params.id, invitee.participant_email]);
      for (const choice of choices) {
        await client.query(
          'INSERT INTO votes (poll_id, voter_name, voter_email, choice) VALUES ($1, $2, $3, $4)',
          [req.params.id, invitee.participant_name || invitee.participant_email, invitee.participant_email, choice]
        );
      }
      await client.query(
        'INSERT INTO poll_response_history (poll_id, participant_email, choices) VALUES ($1, $2, $3::jsonb)',
        [req.params.id, invitee.participant_email, JSON.stringify(choices)]
      );
      await client.query('UPDATE poll_invitees SET responded_at = NOW() WHERE poll_id = $1 AND LOWER(participant_email) = LOWER($2)', [req.params.id, invitee.participant_email]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    res.json({ message: choices[0] === 'none' ? 'Your “can’t attend” response has been saved.' : 'Your availability has been saved.' });
  } catch (error) {
    console.error('Error saving Are you Free response:', error);
    res.status(500).json({ error: error.message || 'Could not save your response.' });
  }
});

app.get('/api/polls/:id/tracking', requireAuth, async (req, res) => {
  try {
    const pollResult = await getPool().query('SELECT id, timer_end, is_closed, availability_config FROM polls WHERE id = $1', [req.params.id]);
    if (!pollResult.rows.length) return res.status(404).json({ error: 'Poll not found' });
    const poll = pollResult.rows[0];
    const invitees = await getPool().query(`
      SELECT pi.participant_name AS name, pi.participant_email AS email, pi.access_token, pi.responded_at,
        EXISTS (SELECT 1 FROM participant_workflow_consent c
          WHERE LOWER(c.participant_email) = LOWER(pi.participant_email)) AS consent_recorded,
        (SELECT c.agreed_at FROM participant_workflow_consent c
          WHERE LOWER(c.participant_email) = LOWER(pi.participant_email) LIMIT 1) AS consent_agreed_at,
        (SELECT c.consent_version FROM participant_workflow_consent c
          WHERE LOWER(c.participant_email) = LOWER(pi.participant_email) LIMIT 1) AS consent_version,
        CASE WHEN pi.responded_at IS NULL THEN 'no_response'
             WHEN EXISTS (SELECT 1 FROM votes v WHERE v.poll_id = pi.poll_id AND LOWER(v.voter_email) = LOWER(pi.participant_email) AND v.choice = 'none') THEN 'cannot_attend'
             ELSE 'responded' END AS status,
        COALESCE((SELECT json_agg(v.choice ORDER BY v.choice) FROM votes v
          WHERE v.poll_id = pi.poll_id AND LOWER(v.voter_email) = LOWER(pi.participant_email)), '[]'::json) AS choices
      FROM poll_invitees pi WHERE pi.poll_id = $1 ORDER BY LOWER(pi.participant_name), LOWER(pi.participant_email)
    `, [req.params.id]);
    const emailLog = await getPool().query('SELECT status_filter, recipient_emails, recorded_at FROM poll_email_log WHERE poll_id = $1 ORDER BY recorded_at DESC', [req.params.id]);
    const actions = await getPool().query(`
      SELECT participant_email AS email, action_key, clicked_at
      FROM poll_invitee_actions WHERE poll_id = $1 ORDER BY clicked_at
    `, [req.params.id]);
    const responseHistory = await getPool().query(`
      SELECT participant_email AS email, choices, submitted_at
      FROM poll_response_history WHERE poll_id = $1 ORDER BY submitted_at
    `, [req.params.id]);
    const customPoll = Boolean(poll.availability_config);
    const deadlinePassed = poll.is_closed || (poll.timer_end && new Date(poll.timer_end) <= new Date());
    const choiceLabels = {};
    if (customPoll) {
      for (const day of poll.availability_config.days || []) {
        for (const slot of day.slots || []) choiceLabels[`${day.id}:${slot.id}`] = `${day.label}, ${day.date} · ${slot.label}`;
      }
      choiceLabels.none = poll.availability_config.fields?.declineLabel || 'Can’t attend these dates';
    }
    const actionsByEmail = new Map();
    actions.rows.forEach(action => {
      const key = String(action.email).toLowerCase();
      if (!actionsByEmail.has(key)) actionsByEmail.set(key, []);
      let actionLabel = ({
        email_pick_dates_clicked: 'Clicked email button: pick dates / attending',
        email_cant_attend_clicked: 'Clicked email button: can’t attend these dates',
        page_cant_attend_clicked: 'Clicked page button: can’t attend these dates',
        future_invites_unsubscribed: 'Unsubscribed from future meetup invitations',
        quick_select_weekdays: 'Used weekday quick select',
        quick_select_weekends: 'Used weekend quick select'
      })[action.action_key];
      if (!actionLabel && action.action_key.startsWith('selected:')) actionLabel = `Selected ${choiceLabels[action.action_key.slice(9)] || action.action_key.slice(9)}`;
      if (!actionLabel && action.action_key.startsWith('unselected:')) actionLabel = `Unselected ${choiceLabels[action.action_key.slice(11)] || action.action_key.slice(11)}`;
      actionsByEmail.get(key).push({ ...action, action_label: actionLabel || action.action_key });
    });
    const historyByEmail = new Map();
    responseHistory.rows.forEach(record => {
      const key = String(record.email).toLowerCase();
      if (!historyByEmail.has(key)) historyByEmail.set(key, []);
      historyByEmail.get(key).push({ ...record, choices: (record.choices || []).map(choice => choiceLabels[choice] || choice) });
    });
    const trackedInvitees = invitees.rows.map(person => {
      let status = person.status;
      if (customPoll && !person.responded_at) status = deadlinePassed ? 'no_response' : 'awaiting_response';
      const rawChoices = person.choices || [];
      return {
        ...person,
        status,
        consent_recorded: Boolean(person.consent_recorded),
        choices: rawChoices.map(choice => choiceLabels[choice] || choice),
        actions: actionsByEmail.get(String(person.email).toLowerCase()) || [],
        response_history: historyByEmail.get(String(person.email).toLowerCase()) || []
      };
    });
    const counts = { responded: 0, cannot_attend: 0, no_response: 0, awaiting_response: 0 };
    trackedInvitees.forEach(person => counts[person.status]++);
    res.json({ invitees: trackedInvitees, counts, email_log: emailLog.rows, deadline_passed: !!deadlinePassed, availability_poll: customPoll });
  } catch (error) {
    console.error('Error fetching poll tracking:', error);
    res.status(500).json({ error: 'Failed to load poll tracking' });
  }
});

app.post('/api/polls/:id/email-log', requireAuth, async (req, res) => {
  try {
    const statusFilter = req.body?.status_filter;
    if (!['all', 'responded', 'cannot_attend', 'no_response'].includes(statusFilter)) {
      return res.status(400).json({ error: 'Choose a valid recipient group.' });
    }
    const tracking = await getPool().query(`
      SELECT pi.participant_email AS email,
        CASE WHEN pi.responded_at IS NULL AND p.availability_config IS NOT NULL AND p.timer_end > NOW() THEN 'awaiting_response'
             WHEN pi.responded_at IS NULL THEN 'no_response'
             WHEN EXISTS (SELECT 1 FROM votes v WHERE v.poll_id = pi.poll_id AND LOWER(v.voter_email) = LOWER(pi.participant_email) AND v.choice = 'none') THEN 'cannot_attend'
             ELSE 'responded' END AS status
      FROM poll_invitees pi JOIN polls p ON p.id = pi.poll_id WHERE pi.poll_id = $1
    `, [req.params.id]);
    if (!tracking.rows.length) return res.status(404).json({ error: 'No tracked invitees exist for this poll.' });
    const emails = tracking.rows.filter(person => statusFilter === 'all' || person.status === statusFilter).map(person => person.email);
    const result = await getPool().query(`
      INSERT INTO poll_email_log (poll_id, status_filter, recipient_emails) VALUES ($1, $2, $3::jsonb)
      RETURNING recorded_at
    `, [req.params.id, statusFilter, JSON.stringify(emails)]);
    res.json({ recorded_at: result.rows[0].recorded_at, recipients: emails.length, emails });
  } catch (error) {
    console.error('Error recording poll email reminder:', error);
    res.status(500).json({ error: 'Failed to record email history' });
  }
});

app.get('/api/polls', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const pollsResult = await pool.query('SELECT * FROM polls ORDER BY created_at DESC');

    const pollsWithVotes = await Promise.all(pollsResult.rows.map(async (poll) => {
      // Count distinct voters for each choice (1 person = 1 vote, even if they voted for multiple options)
      const votesResult = await pool.query(
        'SELECT choice, COUNT(DISTINCT voter_name) as count FROM votes WHERE poll_id = $1 GROUP BY choice',
        [poll.id]
      );

      const counts = { date1: 0, date2: 0, date3: 0, none: 0 };
      let totalVotes = 0;
      votesResult.rows.forEach(row => {
        counts[row.choice] = parseInt(row.count);
        totalVotes += parseInt(row.count);
      });
      const tracked = await pool.query(`
        SELECT COUNT(*)::int AS invited,
               COUNT(*) FILTER (WHERE pi.responded_at IS NOT NULL AND NOT EXISTS (
                 SELECT 1 FROM votes v WHERE v.poll_id = pi.poll_id AND LOWER(v.voter_email) = LOWER(pi.participant_email) AND v.choice = 'none'
               ))::int AS responded,
               COUNT(*) FILTER (WHERE pi.responded_at IS NOT NULL AND EXISTS (
                 SELECT 1 FROM votes v WHERE v.poll_id = pi.poll_id AND LOWER(v.voter_email) = LOWER(pi.participant_email) AND v.choice = 'none'
               ))::int AS cannot_attend,
               COUNT(*) FILTER (WHERE pi.responded_at IS NULL)::int AS unanswered
        FROM poll_invitees pi WHERE pi.poll_id = $1
      `, [poll.id]);
      const trackedCounts = tracked.rows[0];
      const deadlineOpen = Boolean(poll.availability_config) && !poll.is_closed && poll.timer_end && new Date(poll.timer_end) > new Date();
      const awaitingResponse = deadlineOpen ? trackedCounts.unanswered : 0;
      const noResponse = deadlineOpen ? 0 : trackedCounts.unanswered;

      return {
        ...poll,
        votes: totalVotes,
        counts: { ...counts, responded: trackedCounts.responded, cannot_attend: trackedCounts.cannot_attend, no_response: noResponse, awaiting_response: awaitingResponse },
        is_availability_poll: Boolean(poll.availability_config)
      };
    }));

    res.json(pollsWithVotes);
  } catch (error) {
    console.error('Error fetching polls:', error);
    res.status(500).json({ error: 'Failed to fetch polls' });
  }
});

app.get('/api/polls/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const pool = getPool();

    const pollResult = await pool.query('SELECT * FROM polls WHERE id = $1', [id]);
    if (pollResult.rows.length === 0) {
      return res.status(404).json({ error: 'Poll not found' });
    }

    const votesResult = await pool.query(
      `SELECT voter_name, choice FROM votes WHERE poll_id = $1
       ORDER BY submitted_at DESC LIMIT 20`,
      [id]
    );

    // Count distinct voters for each choice (1 person = 1 vote, even if they voted for multiple options)
    const countsResult = await pool.query(
      'SELECT choice, COUNT(DISTINCT voter_name) as count FROM votes WHERE poll_id = $1 GROUP BY choice',
      [id]
    );

    const counts = { date1: 0, date2: 0, date3: 0, none: 0 };
    countsResult.rows.forEach(row => {
      counts[row.choice] = parseInt(row.count);
    });

    const previews = votesResult.rows.map(vote => ({
      initials: vote.voter_name ? vote.voter_name.substring(0, 2).toUpperCase() : '?',
      choice: vote.choice
    }));

    const poll = pollResult.rows[0];
    res.json({
      ...poll,
      counts,
      previews
    });
  } catch (error) {
    console.error('Error fetching poll details:', error);
    res.status(500).json({ error: 'Failed to fetch poll' });
  }
});

app.get('/api/polls/:id/votes', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const pool = getPool();

    const pollResult = await pool.query('SELECT * FROM polls WHERE id = $1', [id]);
    if (pollResult.rows.length === 0) {
      return res.status(404).json({ error: 'Poll not found' });
    }

    const votesResult = await pool.query(
      `SELECT voter_name, voter_email, choice, location_choice, submitted_at FROM votes WHERE poll_id = $1
       ORDER BY submitted_at DESC`,
      [id]
    );

    res.json({ votes: votesResult.rows });
  } catch (error) {
    console.error('Error fetching poll votes:', error);
    res.status(500).json({ error: 'Failed to fetch votes' });
  }
});

app.delete('/api/polls/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const pool = getPool();

    await pool.query('DELETE FROM polls WHERE id = $1', [id]);
    res.json({ id, message: 'Poll deleted successfully' });
  } catch (error) {
    console.error('Error deleting poll:', error);
    res.status(500).json({ error: 'Failed to delete poll' });
  }
});

// Manually close a poll without deleting its votes or results
app.patch('/api/polls/:id/close', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const pool = getPool();
    const result = await pool.query(
      'UPDATE polls SET is_closed = TRUE WHERE id = $1 RETURNING id',
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Poll not found' });
    }

    res.json({ id, message: 'Poll closed successfully' });
  } catch (error) {
    console.error('Error closing poll:', error);
    res.status(500).json({ error: 'Failed to close poll' });
  }
});

// Extend poll deadline
app.patch('/api/polls/:id', requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { extend_hours } = req.body;

    if (!extend_hours || extend_hours < 1) {
      return res.status(400).json({ error: 'Invalid extend_hours value' });
    }

    const pool = getPool();

    // Get current poll
    const pollResult = await pool.query('SELECT timer_end FROM polls WHERE id = $1', [id]);
    if (pollResult.rows.length === 0) {
      return res.status(404).json({ error: 'Poll not found' });
    }

    const currentTimerEnd = pollResult.rows[0].timer_end;

    // Calculate new deadline by adding hours to current timer_end
    const newTimerEnd = new Date(new Date(currentTimerEnd).getTime() + extend_hours * 60 * 60 * 1000);

    // Update the poll
    await pool.query(
      'UPDATE polls SET timer_end = $1 WHERE id = $2',
      [newTimerEnd, id]
    );

    res.json({
      id,
      message: `Deadline extended by ${extend_hours} hour${extend_hours !== 1 ? 's' : ''}`,
      new_deadline: newTimerEnd
    });
  } catch (error) {
    console.error('Error extending poll deadline:', error);
    res.status(500).json({ error: 'Failed to extend deadline' });
  }
});

// ===== API: Feedback =====

app.post('/api/feedback', requireAuth, async (req, res) => {
  try {
    const { title, description, event_name, submission_message, is_anonymous, questions, timer_minutes } = req.body;
    if (!title || !Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({ error: 'A title and at least one question are required' });
    }

    const allowedTypes = ['text', 'rating', 'yes_no', 'single_select', 'multiple_select', 'checkbox'];
    const cleanQuestions = questions.map((question, index) => ({
      id: `q${index + 1}`,
      text: String(question.text || '').trim(),
      type: allowedTypes.includes(question.type) ? question.type : 'text',
      required: Boolean(question.required),
      options: ['single_select', 'multiple_select'].includes(question.type)
        ? (Array.isArray(question.options) ? question.options : [])
            .map(option => String(option).trim())
            .filter(Boolean)
        : []
    }));

    if (cleanQuestions.some(question => !question.text)) {
      return res.status(400).json({ error: 'Every question must have text' });
    }
    if (cleanQuestions.some(question => ['single_select', 'multiple_select'].includes(question.type) && question.options.length < 2)) {
      return res.status(400).json({ error: 'Choice questions need at least two options' });
    }

    const feedbackId = uuidv4();
    const resultsShareToken = crypto.randomBytes(24).toString('hex');
    const timerMinutes = Number(timer_minutes);
    const timerEnd = Number.isFinite(timerMinutes) && timerMinutes > 0
      ? new Date(Date.now() + timerMinutes * 60000)
      : null;
    const pool = getPool();

    await pool.query(
      `INSERT INTO feedback_forms
       (id, title, description, event_name, submission_message, results_share_token, is_anonymous, questions, timer_end)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
      [feedbackId, title.trim(), description?.trim() || null, event_name?.trim() || null,
        submission_message?.trim() || null, resultsShareToken, true,
        JSON.stringify(cleanQuestions), timerEnd]
    );

    const origin = `${req.protocol}://${req.get('host')}`;
    res.json({
      id: feedbackId,
      response_url: `${origin}/feedback-response?token=${feedbackId}`,
      results_url: `${origin}/feedback-results?token=${resultsShareToken}`
    });
  } catch (error) {
    console.error('Error creating feedback form:', error);
    res.status(500).json({ error: 'Failed to create feedback form' });
  }
});

app.get('/api/feedback', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.query(`
      SELECT f.*, COUNT(r.id)::int AS response_count
      FROM feedback_forms f
      LEFT JOIN feedback_responses r ON r.feedback_id = f.id
      GROUP BY f.id
      ORDER BY f.created_at DESC
    `);
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching feedback forms:', error);
    res.status(500).json({ error: 'Failed to fetch feedback forms' });
  }
});

app.get('/api/feedback/:id/results', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const formResult = await pool.query('SELECT * FROM feedback_forms WHERE id = $1', [req.params.id]);
    if (formResult.rows.length === 0) {
      return res.status(404).json({ error: 'Feedback form not found' });
    }
    const responsesResult = await pool.query(
      `SELECT id, respondent_name, respondent_email, answers, submitted_at
       FROM feedback_responses WHERE feedback_id = $1 ORDER BY submitted_at DESC`,
      [req.params.id]
    );
    res.json({ form: formResult.rows[0], responses: responsesResult.rows });
  } catch (error) {
    console.error('Error fetching feedback results:', error);
    res.status(500).json({ error: 'Failed to fetch feedback results' });
  }
});

app.get('/api/public-feedback-results/:token', async (req, res) => {
  try {
    const pool = getPool();
    const formResult = await pool.query(
      `SELECT * FROM feedback_forms WHERE results_share_token = $1`,
      [req.params.token]
    );
    if (!formResult.rows.length) return res.status(404).json({ error: 'Results link not found' });
    const form = formResult.rows[0];
    const responsesResult = await pool.query(
      `SELECT id, answers, submitted_at FROM feedback_responses
       WHERE feedback_id = $1 ORDER BY submitted_at DESC`,
      [form.id]
    );
    delete form.results_share_token;
    res.json({ form, responses: responsesResult.rows });
  } catch (error) {
    console.error('Error fetching shared feedback results:', error);
    res.status(500).json({ error: 'Failed to fetch results' });
  }
});

app.get('/api/feedback/:id/export.xlsx', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const formResult = await pool.query('SELECT * FROM feedback_forms WHERE id = $1', [req.params.id]);
    if (!formResult.rows.length) return res.status(404).json({ error: 'Feedback form not found' });
    const form = formResult.rows[0];
    const result = await pool.query(
      'SELECT id, answers, submitted_at FROM feedback_responses WHERE feedback_id = $1 ORDER BY submitted_at',
      [req.params.id]
    );
    const rows = result.rows.map((response, index) => {
      const row = { 'Response #': index + 1, Submitted: response.submitted_at };
      for (const question of form.questions || []) {
        const value = response.answers?.[question.id];
        row[question.text] = Array.isArray(value) ? value.join('; ') : (value ?? '');
      }
      return row;
    });
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), 'Responses');
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', `attachment; filename="duck-feedback-${req.params.id}.xlsx"`);
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(buffer);
  } catch (error) {
    console.error('Error exporting feedback:', error);
    res.status(500).json({ error: 'Failed to export feedback' });
  }
});

app.patch('/api/feedback/:id/close', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.query(
      'UPDATE feedback_forms SET is_closed = TRUE WHERE id = $1 RETURNING id',
      [req.params.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Feedback form not found' });
    }
    res.json({ message: 'Feedback form closed' });
  } catch (error) {
    console.error('Error closing feedback form:', error);
    res.status(500).json({ error: 'Failed to close feedback form' });
  }
});

app.delete('/api/feedback/:id', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.query('DELETE FROM feedback_forms WHERE id = $1 RETURNING id', [req.params.id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Feedback form not found' });
    }
    res.json({ message: 'Feedback form deleted' });
  } catch (error) {
    console.error('Error deleting feedback form:', error);
    res.status(500).json({ error: 'Failed to delete feedback form' });
  }
});

app.get('/api/public-feedback/:id', async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.query(
      `SELECT id, title, description, event_name, submission_message, is_anonymous, questions, timer_end, is_closed
       FROM feedback_forms WHERE id = $1`,
      [req.params.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Feedback form not found' });
    }
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error fetching public feedback form:', error);
    res.status(500).json({ error: 'Failed to fetch feedback form' });
  }
});

app.post('/api/public-feedback/:id/responses', async (req, res) => {
  try {
    const pool = getPool();
    const formResult = await pool.query('SELECT * FROM feedback_forms WHERE id = $1', [req.params.id]);
    if (formResult.rows.length === 0) {
      return res.status(404).json({ error: 'Feedback form not found' });
    }

    const form = formResult.rows[0];
    if (form.is_closed || (form.timer_end && new Date() > new Date(form.timer_end))) {
      return res.status(400).json({ error: 'This feedback form is closed' });
    }

    const { respondent_name, respondent_email, answers } = req.body;
    if (!form.is_anonymous && (!respondent_name?.trim() || !respondent_email?.trim())) {
      return res.status(400).json({ error: 'Name and email are required' });
    }
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
      return res.status(400).json({ error: 'Answers are required' });
    }

    const questions = form.questions || [];
    const cleanAnswers = {};
    for (const question of questions) {
      const answer = answers[question.id];
      if (question.type === 'multiple_select') {
        if (answer !== undefined && !Array.isArray(answer)) {
          return res.status(400).json({ error: `Invalid answer for "${question.text}"` });
        }
        const selected = answer || [];
        if (selected.some(option => !question.options.includes(option))) {
          return res.status(400).json({ error: `Invalid option selected for "${question.text}"` });
        }
        const otherOption = question.options.find(option => option.toLowerCase() === 'other');
        if (otherOption && selected.includes(otherOption)) {
          const otherText = String(answers[`${question.id}_other`] || '').trim();
          if (!otherText) {
            return res.status(400).json({ error: `Please specify the "Other" answer for "${question.text}"` });
          }
          cleanAnswers[question.id] = selected.map(option =>
            option === otherOption ? `Other: ${otherText}` : option
          );
        } else {
          cleanAnswers[question.id] = selected;
        }
      } else if (question.type === 'single_select') {
        const selected = answer === undefined ? '' : String(answer);
        if (selected && !question.options.includes(selected)) {
          return res.status(400).json({ error: `Invalid option selected for "${question.text}"` });
        }
        cleanAnswers[question.id] = selected;
      } else if (question.type === 'checkbox') {
        cleanAnswers[question.id] = answer === true;
      } else {
        cleanAnswers[question.id] = answer === undefined ? '' : String(answer);
      }
    }

    const missingRequired = questions.some(question => {
      if (!question.required) return false;
      const answer = cleanAnswers[question.id];
      if (question.type === 'multiple_select') return !Array.isArray(answer) || answer.length === 0;
      if (question.type === 'checkbox') return answer !== true;
      return answer === undefined || String(answer).trim() === '';
    });
    if (missingRequired) {
      return res.status(400).json({ error: 'Please answer all required questions' });
    }

    await pool.query(
      `INSERT INTO feedback_responses (feedback_id, respondent_name, respondent_email, answers)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [
        req.params.id,
        form.is_anonymous ? null : respondent_name.trim(),
        form.is_anonymous ? null : respondent_email.trim(),
        JSON.stringify(cleanAnswers)
      ]
    );
    res.json({ message: form.submission_message || 'Thank you for your feedback!' });
  } catch (error) {
    console.error('Error saving feedback response:', error);
    res.status(500).json({ error: 'Failed to save feedback' });
  }
});

// ===== API: Voting =====

app.get('/api/vote/:pollId', async (req, res) => {
  try {
    const { pollId } = req.params;
    const pool = getPool();

    const pollResult = await pool.query('SELECT * FROM polls WHERE id = $1', [pollId]);
    if (pollResult.rows.length === 0) {
      return res.status(404).json({ error: 'Poll not found' });
    }

    const poll = pollResult.rows[0];
    let invitee = null;
    if (req.query.invite) {
      const inviteeResult = await pool.query(`
        SELECT participant_name, participant_email FROM poll_invitees
        WHERE poll_id = $1 AND access_token = $2
      `, [pollId, req.query.invite]);
      if (!inviteeResult.rows.length) return res.status(404).json({ error: 'This personal poll link is invalid.' });
      invitee = inviteeResult.rows[0];
    }

    const votesResult = await pool.query(
      `SELECT voter_name, choice FROM votes WHERE poll_id = $1
       ORDER BY submitted_at DESC LIMIT 20`,
      [pollId]
    );

    // Count distinct voters for each choice (1 person = 1 vote, even if they voted for multiple options)
    const countsResult = await pool.query(
      'SELECT choice, COUNT(DISTINCT voter_name) as count FROM votes WHERE poll_id = $1 GROUP BY choice',
      [pollId]
    );

    const counts = { date1: 0, date2: 0, date3: 0, none: 0 };
    countsResult.rows.forEach(row => {
      counts[row.choice] = parseInt(row.count);
    });

    const previews = votesResult.rows.map(vote => ({
      initials: vote.voter_name ? vote.voter_name.substring(0, 2).toUpperCase() : '?',
      choice: vote.choice
    }));

    res.json({
      title: poll.title,
      description: poll.description,
      duration: poll.duration,
      expected: poll.expected,
      date1: poll.date1,
      time1: poll.time1,
      date2: poll.date2,
      time2: poll.time2,
      date3: poll.date3,
      time3: poll.time3,
      timer_end: poll.timer_end,
      is_closed: poll.is_closed,
      location: poll.location,
      about_section: poll.about_section,
      participation_section: poll.participation_section,
      important_section: poll.important_section,
      faq_link: poll.faq_link,
      faq_title: poll.faq_title,
      invitee,
      counts,
      previews
    });
  } catch (error) {
    console.error('Error fetching poll for voting:', error);
    res.status(500).json({ error: 'Failed to fetch poll' });
  }
});

app.post('/api/vote/:pollId', async (req, res) => {
  try {
    const { pollId } = req.params;
    const { voter_name, voter_email, choices, location_choice, invite_token } = req.body;

    if (!Array.isArray(choices) || choices.length === 0) {
      return res.status(400).json({ error: 'At least one choice is required' });
    }

    const validChoices = ['date1', 'date2', 'date3', 'none'];
    if (!choices.every(choice => validChoices.includes(choice))) {
      return res.status(400).json({ error: 'Invalid choice(s)' });
    }
    if (choices.includes('none') && choices.length !== 1) {
      return res.status(400).json({ error: '“Can’t attend” must be submitted by itself.' });
    }

    const pool = getPool();
    const pollResult = await pool.query('SELECT * FROM polls WHERE id = $1', [pollId]);
    if (pollResult.rows.length === 0) {
      return res.status(404).json({ error: 'Poll not found' });
    }

    const poll = pollResult.rows[0];
    if (poll.is_closed) {
      return res.status(400).json({ error: 'Voting has ended' });
    }

    if (poll.timer_end && new Date() > new Date(poll.timer_end)) {
      return res.status(400).json({ error: 'Voting has ended' });
    }
    const invitees = await pool.query('SELECT COUNT(*)::int AS count FROM poll_invitees WHERE poll_id = $1', [pollId]);
    let verifiedInvitee = null;
    if (invitees.rows[0].count > 0) {
      if (!invite_token || !voter_email) return res.status(400).json({ error: 'Use your personal invitation link and enter its invited email address.' });
      const inviteeResult = await pool.query(`
        SELECT participant_email, participant_name FROM poll_invitees
        WHERE poll_id = $1 AND access_token = $2 AND LOWER(participant_email) = LOWER($3)
      `, [pollId, invite_token, String(voter_email).trim()]);
      if (!inviteeResult.rows.length) return res.status(403).json({ error: 'This email does not match the personal invitation link.' });
      verifiedInvitee = inviteeResult.rows[0];
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const canonicalEmail = verifiedInvitee?.participant_email || (voter_email ? String(voter_email).trim().toLowerCase() : null);
      if (canonicalEmail) {
        await client.query('DELETE FROM votes WHERE poll_id = $1 AND LOWER(voter_email) = LOWER($2)', [pollId, canonicalEmail]);
      }
      for (const choice of choices) {
        await client.query(
          'INSERT INTO votes (poll_id, voter_name, voter_email, choice, location_choice) VALUES ($1, $2, $3, $4, $5)',
          [pollId, verifiedInvitee?.participant_name || voter_name || 'Anonymous', canonicalEmail, choice, location_choice || null]
        );
      }
      if (verifiedInvitee) {
        await client.query('UPDATE poll_invitees SET responded_at = NOW() WHERE poll_id = $1 AND LOWER(participant_email) = LOWER($2)', [pollId, canonicalEmail]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    res.json({ message: 'Vote recorded' });
  } catch (error) {
    console.error('Error recording vote:', error);
    res.status(500).json({ error: 'Failed to record vote' });
  }
});

// ===== API: Upload Data =====
app.post('/api/upload-data/preview', requireAuth, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file provided.' });
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer', defval: '', raw: false });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    if (!sheet || !sheet['!ref']) return res.status(400).json({ error: 'The first worksheet is empty.' });
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: '', raw: false });
    if (!rows.length) return res.status(400).json({ error: 'No participant rows found in the first worksheet.' });
    const emailKey = Object.keys(rows[0]).find(key => ['email'].includes(key.trim().toLowerCase()));
    if (!emailKey) return res.status(400).json({ error: 'The spreadsheet needs an Email column.' });
    const issues = [];
    const seen = new Map();
    const normalizedEmails = [];
    rows.forEach((row, index) => {
      const email = String(row[emailKey] || '').trim().toLowerCase();
      const rowNumber = index + 2;
      if (!email) issues.push({ row: rowNumber, type: 'missing_email', message: 'Email is blank; import cannot match this record to a person.' });
      else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) issues.push({ row: rowNumber, type: 'invalid_email', message: `Invalid email address: ${email}` });
      else {
        normalizedEmails.push(email);
        if (seen.has(email)) issues.push({ row: rowNumber, type: 'duplicate_in_file', message: `Email also appears on row ${seen.get(email)}: ${email}` });
        else seen.set(email, rowNumber);
      }
    });
    const pool = getPool();
    const existing = normalizedEmails.length ? await pool.query(`
      SELECT LOWER(COALESCE(data->>'Email', data->>'email')) AS email, COUNT(*)::int AS count
      FROM imported_data WHERE LOWER(COALESCE(data->>'Email', data->>'email')) = ANY($1::text[])
      GROUP BY LOWER(COALESCE(data->>'Email', data->>'email'))
    `, [normalizedEmails]) : { rows: [] };
    const existingCounts = new Map(existing.rows.map(row => [row.email, row.count]));
    for (const [email, row] of seen.entries()) {
      const count = existingCounts.get(email) || 0;
      if (count > 1) issues.push({ row, type: 'duplicate_in_database', message: `Email already appears ${count} times in participant data: ${email}` });
    }
    res.json({ fileName: req.file.originalname, totalRows: rows.length, columns: Object.keys(rows[0]), preview: rows.slice(0, 10), issues, canImport: !issues.some(issue => ['missing_email', 'invalid_email', 'duplicate_in_file', 'duplicate_in_database'].includes(issue.type)), existingMatches: [...seen.keys()].filter(email => (existingCounts.get(email) || 0) === 1).length });
  } catch (error) {
    console.error('Error previewing participant upload:', error);
    res.status(400).json({ error: `Could not read the spreadsheet: ${error.message}` });
  }
});

app.post('/api/upload-data', requireAuth, upload.single('file'), async (req, res) => {
  try {
    console.log('1. File received');
    if (!req.file) {
      return res.status(400).json({ error: 'No file provided' });
    }

    // Parse Excel file with all rows
    console.log(`Parsing file: ${req.file.originalname}`);

    const workbook = XLSX.read(req.file.buffer, {
      type: 'buffer',
      defval: '',
      raw: false
    });

    const sheetName = workbook.SheetNames[0];
    console.log(`Sheet name: ${sheetName}`);

    const worksheet = workbook.Sheets[sheetName];
    console.log(`Worksheet range: ${worksheet['!ref']}`);

    // Ensure we read ALL rows by explicitly setting range
    let range = worksheet['!ref'];
    if (!range) {
      console.error('No range found in worksheet');
      return res.status(400).json({ error: 'Unable to determine worksheet range' });
    }

    // Extract row count from range (e.g., "A1:Z1000" -> 1000)
    const rangeParts = range.split(':');
    const endCell = rangeParts[1];
    const rowMatch = endCell.match(/\d+/);
    const totalRowsInSheet = rowMatch ? parseInt(rowMatch[0]) : 0;
    console.log(`Total rows in sheet: ${totalRowsInSheet}`);

    // Alternative: Read cells directly from worksheet
    function readAllRows(ws) {
      const result = [];
      if (!ws['!ref']) return result;

      const range = XLSX.utils.decode_range(ws['!ref']);
      console.log(`Decoded range: ${JSON.stringify(range)}`);

      // Get headers from first row
      const headers = [];
      for (let C = range.s.c; C <= range.e.c; C++) {
        const cell = ws[XLSX.utils.encode_cell({ r: 0, c: C })];
        headers.push(cell ? String(cell.v) : '');
      }

      // Read all data rows
      for (let R = 1; R <= range.e.r; R++) {
        const row = {};
        let hasData = false;

        for (let C = range.s.c; C <= range.e.c; C++) {
          const cell = ws[XLSX.utils.encode_cell({ r: R, c: C })];
          // Convert all values to strings to ensure JSON serializable
          const value = cell ? String(cell.v) : '';
          row[headers[C - range.s.c]] = value;
          if (value !== undefined && value !== '' && value !== 'undefined') hasData = true;
        }

        if (hasData) {
          result.push(row);
        }
      }

      return result;
    }

    const data = readAllRows(worksheet);
    console.log('2. Excel parsed:', data.length, 'rows');
    console.log(`Excel file parsed: Found ${data.length} data rows from direct cell reading`);

    if (!data || data.length === 0) {
      return res.status(400).json({ error: `No data found in Excel file. Sheet has ${totalRowsInSheet} rows but no valid data` });
    }

    const emailKeys = Object.keys(data[0]).filter(key => ['email'].includes(key.trim().toLowerCase()));
    if (!emailKeys.length) return res.status(400).json({ error: 'The spreadsheet needs an Email column.' });
    const emailSeen = new Set();
    const uploadIssues = [];
    data.forEach((row, index) => {
      const email = String(row[emailKeys[0]] || '').trim().toLowerCase();
      if (!email) uploadIssues.push(`row ${index + 2}: missing email`);
      else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) uploadIssues.push(`row ${index + 2}: invalid email ${email}`);
      else if (emailSeen.has(email)) uploadIssues.push(`row ${index + 2}: duplicate email ${email}`);
      else emailSeen.add(email);
    });
    if (uploadIssues.length) return res.status(400).json({ error: `Fix these spreadsheet issues before importing: ${uploadIssues.slice(0, 20).join('; ')}${uploadIssues.length > 20 ? `; and ${uploadIssues.length - 20} more` : ''}` });

    const pool = getPool();
    const tableName = 'imported_data';
    const client = await pool.connect();
    let importedRows = 0;
    let updatedRows = 0;
    let skippedRows = 0;

    try {
      await client.query('BEGIN');
      // Serialize imports so concurrent uploads cannot create duplicate participant rows.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('imported_data_upload'))");
      await client.query(`
        CREATE TABLE IF NOT EXISTS ${tableName} (
          id SERIAL PRIMARY KEY,
          data JSONB NOT NULL,
          data_hash VARCHAR(64) UNIQUE NOT NULL,
          imported_at TIMESTAMP DEFAULT NOW()
        )
      `);

      for (let i = 0; i < data.length; i++) {
        const row = data[i];
        const rowEmailKey = Object.keys(row).find(key => key.trim().toLowerCase() === 'email');
        const email = String(rowEmailKey ? row[rowEmailKey] : '').trim();
        let existingParticipant = null;

        if (email) {
          const existing = await client.query(`
            SELECT id, data, data_hash FROM ${tableName}
            WHERE LOWER(COALESCE(data->>'Email', data->>'email')) = LOWER($1)
            ORDER BY id LIMIT 2 FOR UPDATE
          `, [email]);
          if (existing.rows.length > 1) {
            throw new Error(`Multiple existing participant rows use ${email}. Resolve the duplicate before importing.`);
          }
          existingParticipant = existing.rows[0] || null;
          if (existingParticipant) {
            const canonicalEmail = existingParticipant.data.Email || existingParticipant.data.email;
            if (rowEmailKey) row[rowEmailKey] = canonicalEmail;
          }
        }

        const rowString = JSON.stringify(row);
        const dataHash = crypto.createHash('sha256').update(rowString).digest('hex');
        if (existingParticipant) {
          if (existingParticipant.data_hash === dataHash) {
            skippedRows++;
            continue;
          }
          await client.query(
            `UPDATE ${tableName} SET data = $1, data_hash = $2, imported_at = NOW() WHERE id = $3`,
            [rowString, dataHash, existingParticipant.id]
          );
          updatedRows++;
          continue;
        }

        const inserted = await client.query(
          `INSERT INTO ${tableName} (data, data_hash) VALUES ($1, $2) ON CONFLICT (data_hash) DO NOTHING RETURNING id`,
          [rowString, dataHash]
        );
        if (inserted.rowCount) importedRows++;
        else skippedRows++;

        if ((i + 1) % 100 === 0) {
          console.log(`Processed ${i + 1} rows, added ${importedRows}, updated ${updatedRows}...`);
        }
      }

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    console.log(`Import complete: ${importedRows} added, ${updatedRows} updated, ${skippedRows} unchanged out of ${data.length} total`);

    // Get preview of imported rows (max 10)
    const previewResult = await pool.query(`
      SELECT data FROM ${tableName} ORDER BY imported_at DESC LIMIT 10
    `);

    // JSONB columns return as objects, not strings - no need to parse
    const preview = previewResult.rows.map(row => row.data);
    const columns_response = Object.keys(data[0]);

    res.json({
      importedRows,
      updatedRows,
      skippedRows,
      totalRows: data.length,
      preview,
      columns: columns_response,
      message: `Added ${importedRows} participants, updated ${updatedRows}, and skipped ${skippedRows} unchanged rows`
    });
  } catch (error) {
    console.error('Error uploading data:', error);
    const errorMessage = error && error.message ? error.message : String(error);
    console.error('Error message:', errorMessage);
    console.error('Error type:', typeof error);
    console.error('Error toString:', error.toString());

    try {
      res.status(500).json({ error: `Failed to upload data: ${errorMessage}` });
    } catch (jsonError) {
      console.error('Failed to send JSON response:', jsonError);
      res.status(500).send(`Failed to upload data: ${errorMessage}`);
    }
  }
});

// ===== API: Dashboard =====
app.get('/api/groups/export.xlsx', requireAuth, async (req, res) => {
  try {
    const groupName = String(req.query.group || '');
    const validGroups = new Set([
      'Mono Long-Term', 'Mono Casual', 'Poly/ENM Long-Term',
      'Poly/ENM Casual', 'Friends', 'LGBTQ+'
    ]);
    if (!validGroups.has(groupName)) return res.status(400).json({ error: 'Choose a valid group to export.' });

    const result = await getPool().query('SELECT data FROM imported_data ORDER BY imported_at ASC');
    const people = result.rows.map(({ data }) => {
      const person = data || {};
      const gender = person.Gender || '';
      const attractedTo = person['Attracted To'] || '';
      let sexuality = 'Other';
      if (gender === 'Man' && attractedTo.includes('Woman')) sexuality = 'Straight';
      else if (gender === 'Man' && attractedTo.includes('Man')) sexuality = 'Gay';
      else if (gender === 'Woman' && attractedTo.includes('Man')) sexuality = 'Straight';
      else if (gender === 'Woman' && attractedTo.includes('Woman')) sexuality = 'Lesbian';
      else if (attractedTo.includes('Woman') && attractedTo.includes('Man')) sexuality = 'Bi/Pan';
      else if (attractedTo.includes('Non-binary') || attractedTo.includes('Other')) sexuality = 'Queer';
      return { ...person, Sexuality: sexuality };
    });

    const selectedPeople = people.filter(person => {
      const style = String(person['Relationship Style'] || '').toLowerCase();
      const intention = String(person['Main Intention'] || '').toLowerCase();
      const sexuality = String(person.Sexuality || '').toLowerCase();
      const gender = String(person.Gender || '');
      const mono = style.includes('mono');
      const poly = style.includes('poly') || style.includes('enm');
      const longTerm = intention.includes('long');
      const casual = intention.includes('casual');
      const friends = intention.includes('friend');
      const lgbtq = (gender !== 'Man' && gender !== 'Woman' && gender !== '') ||
        sexuality.includes('gay') || sexuality.includes('lesbian') || sexuality.includes('bi');
      if (groupName === 'Mono Long-Term') return mono && longTerm;
      if (groupName === 'Mono Casual') return mono && casual;
      if (groupName === 'Poly/ENM Long-Term') return poly && longTerm;
      if (groupName === 'Poly/ENM Casual') return poly && casual;
      if (groupName === 'Friends') return friends;
      return lgbtq;
    });

    const orientationForExport = person => {
      const sexuality = String(person.Sexuality || '').toLowerCase();
      if (/\bstraight\b|\bheterosexual\b/.test(sexuality)) return 'Straight';
      if (/\bqueer\b|\bgay\b|\blesbian\b|\bbi(?:sexual)?\b|\bpan(?:sexual)?\b/.test(sexuality)) return 'Queer / Gay / Bi / Pan';
      return 'Not specified';
    };
    const workbook = XLSX.utils.book_new();
    const sections = new Map();
    for (const person of selectedPeople) {
      const gender = String(person.Gender || 'Not Specified');
      const orientation = orientationForExport(person);
      const key = `${gender} - ${orientation}`;
      if (!sections.has(key)) sections.set(key, []);
      sections.get(key).push(person);
    }
    if (!sections.size) return res.status(404).json({ error: 'This group has no people to export.' });

    const usedNames = new Set();
    for (const [sectionName, rows] of sections) {
      rows.sort((a, b) => (parseInt(a.Age || 0, 10) || 0) - (parseInt(b.Age || 0, 10) || 0));
      const columns = [...new Set(rows.flatMap(row => Object.keys(row)))];
      let sheetName = sectionName.replace(/[\\/?*\[\]:]/g, ' ').slice(0, 31).trim() || 'Group';
      const baseName = sheetName;
      let suffix = 2;
      while (usedNames.has(sheetName)) {
        const ending = ` ${suffix++}`;
        sheetName = `${baseName.slice(0, 31 - ending.length)}${ending}`;
      }
      usedNames.add(sheetName);
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows, { header: columns }), sheetName);
    }

    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    const fileGroup = groupName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    res.setHeader('Content-Disposition', `attachment; filename="duck-playspace-${fileGroup}.xlsx"`);
    res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(buffer);
  } catch (error) {
    console.error('Error exporting group workbook:', error);
    res.status(500).json({ error: 'Failed to export this group.' });
  }
});

app.get('/api/dashboard-data', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const tableName = 'imported_data';

    // Get all data from imported_data table in import order
    const result = await pool.query(`
      SELECT data FROM ${tableName} ORDER BY imported_at ASC
    `);

    // JSONB columns return as objects, not strings
    const data = result.rows.map(row => {
      const parsed = row.data;

      // Compute Sexuality from Gender and Attracted To
      const gender = parsed['Gender'] || '';
      const attractedTo = parsed['Attracted To'] || '';
      let sexuality = '';

      if (gender === 'Man' && attractedTo.includes('Woman')) {
        sexuality = 'Straight';
      } else if (gender === 'Man' && attractedTo.includes('Man')) {
        sexuality = 'Gay';
      } else if (gender === 'Woman' && attractedTo.includes('Man')) {
        sexuality = 'Straight';
      } else if (gender === 'Woman' && attractedTo.includes('Woman')) {
        sexuality = 'Lesbian';
      } else if (attractedTo.includes('Woman') && attractedTo.includes('Man')) {
        sexuality = 'Bi/Pan';
      } else if (attractedTo.includes('Non-binary') || attractedTo.includes('Other')) {
        sexuality = 'Queer';
      } else {
        sexuality = 'Other';
      }

      return {
        ...parsed,
        Sexuality: sexuality
      };
    });

    res.json(data);
  } catch (error) {
    console.error('Error fetching dashboard data:', error);
    res.status(500).json({ error: 'Failed to fetch data' });
  }
});

// Edit one participant's uploaded record. If their email changes, carry linked stats along too.
app.put('/api/participants/:email', requireAuth, async (req, res) => {
  const originalEmail = decodeURIComponent(req.params.email);
  const updatedData = req.body?.data;
  if (!updatedData || typeof updatedData !== 'object' || Array.isArray(updatedData)) {
    return res.status(400).json({ error: 'Participant data must be an object.' });
  }
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const existingResult = await client.query(`
      SELECT id, data FROM imported_data
      WHERE LOWER(COALESCE(data->>'Email', data->>'email')) = LOWER($1)
      ORDER BY id LIMIT 2 FOR UPDATE
    `, [originalEmail]);
    if (!existingResult.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Participant was not found.' });
    }
    if (existingResult.rows.length > 1) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'This email identifies multiple uploaded rows. Resolve the duplicate before editing.' });
    }
    const existing = existingResult.rows[0];
    const data = { ...existing.data, ...updatedData };
    const emailKey = Object.hasOwn(data, 'Email') ? 'Email' : (Object.hasOwn(data, 'email') ? 'email' : 'Email');
    const newEmail = String(data[emailKey] || '').trim();
    if (!newEmail) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Email cannot be blank.' });
    }
    if (newEmail.toLowerCase() !== originalEmail.toLowerCase()) {
      const collision = await client.query(`
        SELECT id FROM imported_data
        WHERE LOWER(COALESCE(data->>'Email', data->>'email')) = LOWER($1) AND id <> $2
        LIMIT 1
      `, [newEmail, existing.id]);
      if (collision.rows.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Another participant already uses that email.' });
      }
      // Any uniqueness conflict in linked records aborts the whole edit.
      await client.query('UPDATE event_participation SET email = $1 WHERE LOWER(email) = LOWER($2)', [newEmail, originalEmail]);
      await client.query('UPDATE date_stats SET participant_email = $1 WHERE LOWER(participant_email) = LOWER($2)', [newEmail, originalEmail]);
      await client.query('UPDATE participant_metadata SET email = $1 WHERE LOWER(email) = LOWER($2)', [newEmail, originalEmail]);
    }
    const dataHash = crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
    await client.query('UPDATE imported_data SET data = $1, data_hash = $2 WHERE id = $3', [JSON.stringify(data), dataHash, existing.id]);
    await client.query('COMMIT');
    res.json({ success: true, data });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error updating participant data:', error);
    if (error.code === '23505') return res.status(409).json({ error: 'The change conflicts with another participant record.' });
    res.status(500).json({ error: 'Failed to update participant data.' });
  } finally {
    client.release();
  }
});

app.get('/api/participants/report-flags', requireAuth, async (req, res) => {
  try {
    const result = await getPool().query('SELECT email, reported FROM participant_metadata WHERE reported = TRUE');
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching reported flags:', error);
    res.status(500).json({ error: 'Failed to fetch report flags.' });
  }
});

app.put('/api/participants/:email/reported', requireAuth, async (req, res) => {
  const email = decodeURIComponent(req.params.email);
  const { reported } = req.body || {};
  if (typeof reported !== 'boolean') return res.status(400).json({ error: 'Reported must be true or false.' });
  try {
    const result = await getPool().query(`
      INSERT INTO participant_metadata (email, reported) VALUES ($1, $2)
      ON CONFLICT (email) DO UPDATE SET reported = EXCLUDED.reported, updated_at = NOW()
      RETURNING email, reported
    `, [email, reported]);
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating reported flag:', error);
    res.status(500).json({ error: 'Failed to update report flag.' });
  }
});

// ===== Dashboard API Endpoints =====

// Read date outcomes recorded per participant and event.
app.get('/api/date-stats', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.query(`
      SELECT ds.*, e.name AS event_name, e.date AS event_date
      FROM date_stats ds
      JOIN events e ON e.id = ds.event_id
      ORDER BY e.date DESC NULLS LAST, e.name, ds.participant_email
    `);
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching date stats:', error);
    res.status(500).json({ error: 'Failed to fetch date stats' });
  }
});

// Import event participation and date outcomes without clearing existing records.
app.post('/api/date-stats/import', requireAuth, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a CSV or Excel file to import.' });
  const extension = path.extname(req.file.originalname).toLowerCase();
  if (!['.csv', '.xls', '.xlsx'].includes(extension)) {
    return res.status(400).json({ error: 'Choose a CSV (.csv) or Excel (.xls, .xlsx) file.' });
  }

  const normalizeHeader = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const parseBoolean = (value, label, rowNumber) => {
    if (value === '' || value === null || value === undefined) return null;
    const normalized = String(value).trim().toLowerCase();
    if (['yes', 'y', 'true', '1', 'attended', 'invited', 'paid'].includes(normalized)) return true;
    if (['no', 'n', 'false', '0', 'notattended', 'unpaid'].includes(normalized)) return false;
    throw new Error(`Row ${rowNumber}: ${label} must be Yes or No.`);
  };
  const parseCount = (value, label, rowNumber, allowDecimal = false) => {
    if (value === '' || value === null || value === undefined) return null;
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0 || (!allowDecimal && !Number.isInteger(number))) {
      throw new Error(`Row ${rowNumber}: ${label} must be a non-negative ${allowDecimal ? 'number' : 'whole number'}.`);
    }
    return number;
  };
  const parseNameList = (entry, label, rowNumber) => {
    if (!entry.found) return null;
    const raw = String(entry.value ?? '').trim();
    if (!raw) return [];
    const names = raw.split(/[|;\n]+/).map(name => name.trim()).filter(Boolean);
    if (!names.length) throw new Error(`Row ${rowNumber}: ${label} contains no readable names.`);
    return [...new Set(names)];
  };
  const splitEventIdentity = value => {
    const raw = String(value || '').trim();
    const match = raw.match(/^(.*?)\s*(?:\(([^()]+)\)|\[([^\]]+)\]|\|\s*([^|]+))\s*$/);
    if (!match) return { name: raw, id: '' };
    return { name: (match[1] || '').trim(), id: (match[2] || match[3] || match[4] || '').trim() };
  };
  const parseEventDate = (value, rowNumber) => {
    if (value === null || value === undefined || value === '') return null;
    const raw = String(value).trim();
    const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) throw new Error(`Row ${rowNumber}: Event Date must use YYYY-MM-DD format.`);
    const [, year, month, day] = match;
    const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() + 1 !== Number(month) || date.getUTCDate() !== Number(day)) {
      throw new Error(`Row ${rowNumber}: Event Date is not a valid calendar date.`);
    }
    return raw;
  };

  try {
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer', raw: false });
    const sheetName = workbook.SheetNames[0];
    if (!sheetName) return res.status(400).json({ error: 'The file has no worksheet.' });
    const sourceRows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: '', raw: false });
    if (!sourceRows.length) return res.status(400).json({ error: 'The first worksheet has no data rows.' });
    const firstHeader = normalizeHeader(Object.keys(sourceRows[0])[0]);
    if (!['eventnameandid', 'eventnameid', 'eventname'].includes(firstHeader)) {
      return res.status(400).json({ error: 'The first column must be Event Name and ID. Use a value like Event Name (event-id), followed by Event Date and participant columns.' });
    }

    const rows = sourceRows.map((source, index) => {
      const rowNumber = index + 2;
      const values = new Map(Object.entries(source).map(([key, value]) => [normalizeHeader(key), value]));
      const readEntry = (...aliases) => {
        for (const alias of aliases) {
          const key = normalizeHeader(alias);
          if (values.has(key)) {
            const value = values.get(key);
            return {
              found: true,
              value: value === '' || value === null || value === undefined ? null : String(value).trim()
            };
          }
        }
        return { found: false, value: null };
      };
      const read = (...aliases) => readEntry(...aliases).value;
      const combinedIdentity = read('Event Name and ID', 'Event Name & ID', 'Event Name/ID');
      const separateEventName = read('Event Name', 'Event');
      const separateEventId = read('Event ID', 'event_id');
      const parsedIdentity = splitEventIdentity(combinedIdentity || separateEventName);
      const eventName = parsedIdentity.name;
      const externalEventId = parsedIdentity.id || separateEventId || '';
      const eventDate = parseEventDate(read('Event Date', 'Date'), rowNumber);
      const email = read('Participant Email', 'Email');
      const participantName = read('Participant Name', 'Name');
      if (!eventName || !externalEventId || !email) {
        throw new Error(`Row ${rowNumber}: Event Name and ID, and Participant Email are required. Put the event name and ID in the first column, for example “Riverside Golden Hour (event-id)”.`);
      }
      if (externalEventId.length > 120) throw new Error(`Row ${rowNumber}: Event ID must be 120 characters or fewer.`);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new Error(`Row ${rowNumber}: Participant Email is not a valid email address.`);
      }

      const participation = {
        invited: parseBoolean(read('Invited'), 'Invited', rowNumber),
        responded: parseBoolean(read('Responded'), 'Responded', rowNumber),
        status: read('Participation Status', 'Status'),
        attended: parseBoolean(read('Attended Event', 'Event Attended', 'Attended'), 'Attended Event', rowNumber),
        paid: parseBoolean(read('Paid'), 'Paid', rowNumber),
        amount: parseCount(read('Amount', 'Amount Paid'), 'Amount', rowNumber, true),
        freeEntry: parseBoolean(read('Free Entry'), 'Free Entry', rowNumber),
        referral: parseBoolean(read('Referral'), 'Referral', rowNumber),
        notes: read('Participation Notes')
      };
      const dateStats = {
        attended: parseBoolean(read('Went On Date', 'Had Date', 'Date Attended'), 'Went On Date', rowNumber),
        likesGiven: parseCount(read('Likes Given'), 'Likes Given', rowNumber),
        likesReceived: parseCount(read('Likes Received'), 'Likes Received', rowNumber),
        romanticLikesGiven: parseCount(read('Romantic Likes Given', 'Likes Given Romantic'), 'Romantic Likes Given', rowNumber),
        socialLikesGiven: parseCount(read('Social Likes Given', 'Likes Given Social'), 'Social Likes Given', rowNumber),
        romanticLikesReceived: parseCount(read('Romantic Likes Received', 'Likes Received Romantic'), 'Romantic Likes Received', rowNumber),
        socialLikesReceived: parseCount(read('Social Likes Received', 'Likes Received Social'), 'Social Likes Received', rowNumber),
        romanticMatches: parseCount(read('Romantic Matches'), 'Romantic Matches', rowNumber),
        socialMatches: parseCount(read('Social Matches'), 'Social Matches', rowNumber),
        totalMatches: parseCount(read('Total Matches'), 'Total Matches', rowNumber),
        romanticMatchesNames: parseNameList(readEntry('Romantic Matches Names'), 'Romantic Matches Names', rowNumber),
        socialMatchesNames: parseNameList(readEntry('Social Matches Names'), 'Social Matches Names', rowNumber),
        notes: read('Date Notes')
      };
      const hasParticipation = Object.values(participation).some(value => value !== null);
      const hasDateStats = Object.values(dateStats).some(value => value !== null);
      if (!hasParticipation && !hasDateStats) throw new Error(`Row ${rowNumber}: No event participation or date stats were provided.`);
      return { rowNumber, externalEventId, eventName, eventDate, email, participantName, participation, dateStats, hasParticipation, hasDateStats };
    });

    const seenParticipants = new Set();
    for (const row of rows) {
      const key = `${row.externalEventId.toLowerCase()}|${row.email.toLowerCase()}`;
      if (seenParticipants.has(key)) {
        throw new Error(`Row ${row.rowNumber}: This event and participant email appear more than once in the file.`);
      }
      seenParticipants.add(key);
    }

    const client = await getPool().connect();
    let participationSaved = 0;
    let dateStatsSaved = 0;
    let participantsCreated = 0;
    let participantsUpdated = 0;
    const rollupEmails = new Set();
    try {
      await client.query('BEGIN');
      const resolvedParticipants = new Set();
      for (const row of rows) {
        let eventResult = await client.query(
          'SELECT id, name, external_event_id, date::text AS event_date, is_failed FROM events WHERE external_event_id = $1 LIMIT 1',
          [row.externalEventId]
        );
        if (!eventResult.rows.length && /^\d+$/.test(row.externalEventId)) {
          eventResult = await client.query(
            'SELECT id, name, external_event_id, date::text AS event_date, is_failed FROM events WHERE id = $1 LIMIT 1',
            [Number(row.externalEventId)]
          );
        }
        if (!eventResult.rows.length) {
          eventResult = await client.query(
            'SELECT id, name, external_event_id, date::text AS event_date, is_failed FROM events WHERE LOWER(name) = LOWER($1) LIMIT 1',
            [row.eventName]
          );
        }
        if (!eventResult.rows.length) {
          throw new Error(`Row ${row.rowNumber}: Event “${row.eventName}” (ID ${row.externalEventId}) was not found. Add it in Events first.`);
        }
        const event = eventResult.rows[0];
        if (event.name.toLowerCase() !== row.eventName.toLowerCase()) {
          throw new Error(`Row ${row.rowNumber}: Event ID ${row.externalEventId} belongs to “${event.name}”, not “${row.eventName}”.`);
        }
        if (event.external_event_id && event.external_event_id !== row.externalEventId) {
          throw new Error(`Row ${row.rowNumber}: Event “${event.name}” already has a different Event ID saved.`);
        }
        if (!event.external_event_id) {
          await client.query('UPDATE events SET external_event_id = $1 WHERE id = $2', [row.externalEventId, event.id]);
        }
        if (row.eventDate && event.event_date && row.eventDate !== event.event_date) {
          throw new Error(`Row ${row.rowNumber}: Event Date does not match the saved date for “${event.name}” (ID ${event.id}).`);
        }
        if (row.eventDate && !event.event_date) {
          await client.query('UPDATE events SET date = $1 WHERE id = $2', [row.eventDate, event.id]);
        }
        const resolvedKey = `${event.id}|${row.email.toLowerCase()}`;
        if (resolvedParticipants.has(resolvedKey)) {
          throw new Error(`Row ${row.rowNumber}: This event and participant email appear more than once in the file.`);
        }
        resolvedParticipants.add(resolvedKey);
        if (eventResult.rows[0].is_failed && row.hasDateStats) throw new Error(`Row ${row.rowNumber}: Date stats cannot be recorded for a failed event.`);
        if (eventResult.rows[0].is_failed && (row.participation.paid === true || Number(row.participation.amount || 0) > 0)) {
          throw new Error(`Row ${row.rowNumber}: Failed events cannot record payments or revenue.`);
        }
        const participantResult = await client.query(`
          SELECT id, data, COALESCE(data->>'Email', data->>'email') AS email
          FROM imported_data
          WHERE LOWER(COALESCE(data->>'Email', data->>'email')) = LOWER($1)
          ORDER BY id LIMIT 2 FOR UPDATE
        `, [row.email]);
        if (participantResult.rows.length > 1) {
          throw new Error(`Row ${row.rowNumber}: Multiple participant records use this email. Resolve the duplicate before importing.`);
        }
        let participantEmail;
        if (!participantResult.rows.length) {
          if (!row.participantName) {
            throw new Error(`Row ${row.rowNumber}: Participant Name is required to add a participant that is not already in the database.`);
          }
          const profile = { Name: row.participantName, Email: row.email };
          const profileString = JSON.stringify(profile);
          const profileHash = crypto.createHash('sha256').update(profileString).digest('hex');
          await client.query(
            'INSERT INTO imported_data (data, data_hash) VALUES ($1, $2) ON CONFLICT (data_hash) DO NOTHING',
            [profileString, profileHash]
          );
          participantEmail = row.email;
          participantsCreated++;
        } else {
          const existingParticipant = participantResult.rows[0];
          participantEmail = existingParticipant.email;
          if (row.participantName) {
            const profile = existingParticipant.data || {};
            const nameKey = Object.hasOwn(profile, 'Name') ? 'Name' : Object.hasOwn(profile, 'name') ? 'name' : 'Name';
            if (profile[nameKey] !== row.participantName) {
              profile[nameKey] = row.participantName;
              const profileString = JSON.stringify(profile);
              const profileHash = crypto.createHash('sha256').update(profileString).digest('hex');
              await client.query('UPDATE imported_data SET data = $1, data_hash = $2 WHERE id = $3', [profileString, profileHash, existingParticipant.id]);
              participantsUpdated++;
            }
          }
        }
        const eventId = eventResult.rows[0].id;

        if (row.hasParticipation) {
          const p = row.participation;
          const pFlags = [p.invited, p.responded, p.status, p.attended, p.paid, p.amount, p.freeEntry, p.referral, p.notes].map(value => value !== null);
          await client.query(`
            INSERT INTO event_participation
              (event_id, email, invited, responded, status, attended, paid, amount, free_entry, referral, notes)
            VALUES ($1, $2, COALESCE($3, FALSE), COALESCE($4, FALSE), COALESCE($5, 'waiting'), COALESCE($6, FALSE), COALESCE($7, FALSE), COALESCE($8, 0), COALESCE($9, FALSE), COALESCE($10, FALSE), $11)
            ON CONFLICT (event_id, email) DO UPDATE SET
              invited = CASE WHEN $12 THEN EXCLUDED.invited ELSE event_participation.invited END,
              responded = CASE WHEN $13 THEN EXCLUDED.responded ELSE event_participation.responded END,
              status = CASE WHEN $14 THEN EXCLUDED.status ELSE event_participation.status END,
              attended = CASE WHEN $15 THEN EXCLUDED.attended ELSE event_participation.attended END,
              paid = CASE WHEN $16 THEN EXCLUDED.paid ELSE event_participation.paid END,
              amount = CASE WHEN $17 THEN EXCLUDED.amount ELSE event_participation.amount END,
              free_entry = CASE WHEN $18 THEN EXCLUDED.free_entry ELSE event_participation.free_entry END,
              referral = CASE WHEN $19 THEN EXCLUDED.referral ELSE event_participation.referral END,
              notes = CASE WHEN $20 THEN EXCLUDED.notes ELSE event_participation.notes END,
              updated_at = NOW()
          `, [eventId, participantEmail, p.invited, p.responded, p.status, p.attended, p.paid, p.amount, p.freeEntry, p.referral, p.notes, ...pFlags]);
          participationSaved++;
          rollupEmails.add(participantEmail);
        }

        if (row.hasDateStats) {
          const d = row.dateStats;
          const dFlags = [d.attended, d.likesGiven, d.likesReceived, d.romanticLikesGiven, d.socialLikesGiven,
            d.romanticLikesReceived, d.socialLikesReceived, d.romanticMatches, d.socialMatches, d.notes,
            d.romanticMatchesNames, d.socialMatchesNames, d.totalMatches].map(value => value !== null);
          await client.query(`
            INSERT INTO date_stats
            (event_id, participant_email, attended, likes_given, likes_received, romantic_likes_given, social_likes_given,
             romantic_likes_received, social_likes_received, romantic_matches, social_matches, notes,
             romantic_matches_names, social_matches_names, total_matches)
          VALUES ($1, $2, $3, COALESCE($4, COALESCE($6, 0) + COALESCE($7, 0)),
              COALESCE($5, COALESCE($8, 0) + COALESCE($9, 0)), COALESCE($6, 0), COALESCE($7, 0),
              COALESCE($8, 0), COALESCE($9, 0), COALESCE($10, 0), COALESCE($11, 0), $12,
              COALESCE($13::jsonb, '[]'::jsonb), COALESCE($14::jsonb, '[]'::jsonb), $15)
            ON CONFLICT (event_id, participant_email) DO UPDATE SET
              attended = CASE WHEN $16 THEN EXCLUDED.attended ELSE date_stats.attended END,
              likes_given = CASE WHEN $17 THEN EXCLUDED.likes_given
                WHEN ($19 OR $20) THEN (CASE WHEN $19 THEN EXCLUDED.romantic_likes_given ELSE date_stats.romantic_likes_given END
                  + CASE WHEN $20 THEN EXCLUDED.social_likes_given ELSE date_stats.social_likes_given END)
                ELSE date_stats.likes_given END,
              likes_received = CASE WHEN $18 THEN EXCLUDED.likes_received
                WHEN ($21 OR $22) THEN (CASE WHEN $21 THEN EXCLUDED.romantic_likes_received ELSE date_stats.romantic_likes_received END
                  + CASE WHEN $22 THEN EXCLUDED.social_likes_received ELSE date_stats.social_likes_received END)
                ELSE date_stats.likes_received END,
              romantic_likes_given = CASE WHEN $19 THEN EXCLUDED.romantic_likes_given ELSE date_stats.romantic_likes_given END,
              social_likes_given = CASE WHEN $20 THEN EXCLUDED.social_likes_given ELSE date_stats.social_likes_given END,
              romantic_likes_received = CASE WHEN $21 THEN EXCLUDED.romantic_likes_received ELSE date_stats.romantic_likes_received END,
              social_likes_received = CASE WHEN $22 THEN EXCLUDED.social_likes_received ELSE date_stats.social_likes_received END,
              romantic_matches = CASE WHEN $23 THEN EXCLUDED.romantic_matches ELSE date_stats.romantic_matches END,
              social_matches = CASE WHEN $24 THEN EXCLUDED.social_matches ELSE date_stats.social_matches END,
              notes = CASE WHEN $25 THEN EXCLUDED.notes ELSE date_stats.notes END,
              romantic_matches_names = CASE WHEN $26 THEN EXCLUDED.romantic_matches_names ELSE date_stats.romantic_matches_names END,
              social_matches_names = CASE WHEN $27 THEN EXCLUDED.social_matches_names ELSE date_stats.social_matches_names END,
              total_matches = CASE WHEN $28 THEN EXCLUDED.total_matches ELSE date_stats.total_matches END,
              updated_at = NOW()
          `, [eventId, participantEmail, d.attended, d.likesGiven, d.likesReceived, d.romanticLikesGiven, d.socialLikesGiven,
            d.romanticLikesReceived, d.socialLikesReceived, d.romanticMatches, d.socialMatches, d.notes,
            d.romanticMatchesNames === null ? null : JSON.stringify(d.romanticMatchesNames),
            d.socialMatchesNames === null ? null : JSON.stringify(d.socialMatchesNames), d.totalMatches, ...dFlags]);
          dateStatsSaved++;
        }
      }
      await refreshParticipantRollups(client, [...rollupEmails]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    res.json({ rowsProcessed: rows.length, participationSaved, dateStatsSaved, participantsCreated, participantsUpdated,
      message: 'Import saved. Existing event and participant records were updated only for fields present in the file; other saved records were kept.' });
  } catch (error) {
    console.error('Error importing event stats:', error);
    res.status(400).json({ error: error.message || 'Failed to import event stats.' });
  }
});

// Save or update one participant's outcomes for an event.
app.post('/api/date-stats', requireAuth, async (req, res) => {
  try {
    const { eventId, participantEmail, attended = true, romanticLikesGiven = 0, socialLikesGiven = 0,
      romanticLikesReceived = 0, socialLikesReceived = 0, romanticMatches = 0, socialMatches = 0, notes = '' } = req.body;
    const counts = [romanticLikesGiven, socialLikesGiven, romanticLikesReceived, socialLikesReceived, romanticMatches, socialMatches];
    const numericEventId = Number(eventId);
    if (!Number.isInteger(numericEventId) || numericEventId <= 0 ||
        typeof participantEmail !== 'string' || !participantEmail.trim() ||
        (attended !== null && typeof attended !== 'boolean') ||
        counts.some(value => !Number.isInteger(Number(value)) || Number(value) < 0) ||
        typeof notes !== 'string' || notes.length > 1000) {
      return res.status(400).json({ error: 'Choose an event and participant, and enter non-negative whole-number counts.' });
    }

    const pool = getPool();
    const eventResult = await pool.query('SELECT is_failed FROM events WHERE id = $1', [numericEventId]);
    if (!eventResult.rows.length) return res.status(404).json({ error: 'Event not found.' });
    if (eventResult.rows[0].is_failed) return res.status(400).json({ error: 'Date stats cannot be recorded for a failed event.' });
    const participantResult = await pool.query(`
      SELECT COALESCE(data->>'Email', data->>'email') AS email
      FROM imported_data
      WHERE LOWER(COALESCE(data->>'Email', data->>'email')) = LOWER($1)
      ORDER BY id LIMIT 1
    `, [participantEmail.trim()]);
    if (!participantResult.rows.length) return res.status(400).json({ error: 'Participant was not found in participant data.' });
    const canonicalEmail = participantResult.rows[0].email;
    const result = await pool.query(`
      INSERT INTO date_stats
        (event_id, participant_email, attended, likes_given, likes_received, romantic_likes_given, social_likes_given,
         romantic_likes_received, social_likes_received, romantic_matches, social_matches, notes)
      VALUES ($1, $2, $3, $4 + $5, $6 + $7, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (event_id, participant_email) DO UPDATE SET
        attended = COALESCE(EXCLUDED.attended, date_stats.attended),
        likes_given = EXCLUDED.likes_given,
        likes_received = EXCLUDED.likes_received,
        romantic_likes_given = EXCLUDED.romantic_likes_given,
        social_likes_given = EXCLUDED.social_likes_given,
        romantic_likes_received = EXCLUDED.romantic_likes_received,
        social_likes_received = EXCLUDED.social_likes_received,
        romantic_matches = EXCLUDED.romantic_matches,
        social_matches = EXCLUDED.social_matches,
        notes = EXCLUDED.notes,
        updated_at = NOW()
      RETURNING *
    `, [numericEventId, canonicalEmail, attended, ...counts.map(Number), notes.trim()]);
    res.status(200).json(result.rows[0]);
  } catch (error) {
    console.error('Error saving date stats:', error);
    if (error.code === '23503') return res.status(400).json({ error: 'The selected event no longer exists.' });
    res.status(500).json({ error: 'Failed to save date stats' });
  }
});

// Get all events
// Meetup run controls (Step 5): these endpoints manage admin state only.
app.get('/api/meetup-runs', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.query(`
      SELECT r.*,
        COUNT(DISTINCT m.id)::int AS member_count,
        COUNT(DISTINCT m.id) FILTER (WHERE m.seat_status IN ('accepted', 'confirmed'))::int AS accepted_count,
        MAX(a.created_at) AS last_activity_at,
        (SELECT COUNT(*)::int FROM meetup_email_outbox o WHERE o.run_id = r.id AND o.status = 'failed') AS failed_email_count,
        (SELECT COUNT(*)::int FROM meetup_email_outbox o WHERE o.run_id = r.id AND o.status = 'bounced') AS bounced_email_count,
        (SELECT COUNT(*)::int FROM meetup_email_outbox o WHERE o.run_id = r.id AND o.status IN ('queued','sending') AND o.created_at < NOW() - INTERVAL '15 minutes') AS stale_email_count,
        (SELECT MAX(o.updated_at) FROM meetup_email_outbox o WHERE o.run_id = r.id) AS last_email_activity_at,
        (SELECT COUNT(*)::int FROM meetup_run_invitations i WHERE i.run_id = r.id AND i.response_status = 'pending' AND i.sent_at IS NOT NULL AND i.deadline_at <= NOW()) AS overdue_invitation_count,
        (SELECT COUNT(*)::int FROM meetup_run_payments p WHERE p.run_id = r.id AND p.status IN ('pending','unpaid') AND p.deadline_at <= NOW()) AS overdue_payment_count
      FROM meetup_runs r
      LEFT JOIN meetup_run_members m ON m.run_id = r.id
      LEFT JOIN meetup_run_activity a ON a.run_id = r.id
      GROUP BY r.id ORDER BY r.created_at DESC
    `);
    res.json(result.rows);
  } catch (error) {
    console.error('Error listing meetup runs:', error);
    res.status(500).json({ error: 'Failed to load meetup runs' });
  }
});

app.post('/api/meetup-runs', requireAuth, async (req, res) => {
  const { name, groupType, relationshipStyle, intentions = [], eventAt = null } = req.body || {};
  const allowedIntentions = ['Long-term relationship', 'Casual dating', 'Friends / social'];
  if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'Run name is required.' });
  if (!['straight', 'queer'].includes(groupType)) return res.status(400).json({ error: 'Choose straight or queer.' });
  if (!['mono', 'poly_enm'].includes(relationshipStyle)) return res.status(400).json({ error: 'Choose a relationship style.' });
  if (!Array.isArray(intentions) || intentions.some(value => !allowedIntentions.includes(value)) || new Set(intentions).size !== intentions.length) {
    return res.status(400).json({ error: 'Intentions must be a unique set of supported options.' });
  }
  if (eventAt && Number.isNaN(Date.parse(eventAt))) return res.status(400).json({ error: 'Event date is invalid.' });
  try {
    const pool = getPool();
    const id = uuidv4();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const created = await client.query(`
        INSERT INTO meetup_runs (id, name, group_type, relationship_style, intention_set, event_at)
        VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING *
      `, [id, name.trim(), groupType, relationshipStyle, JSON.stringify([...intentions].sort()), eventAt]);
      await client.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, details) VALUES ($1, 'run_created', 'admin', $2::jsonb)`, [id, JSON.stringify({ status: 'draft' })]);
      await client.query('COMMIT');
      res.status(201).json(created.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  } catch (error) {
    console.error('Error creating meetup run:', error);
    res.status(500).json({ error: 'Failed to create meetup run' });
  }
});

app.get('/api/meetup-runs/:id', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const [run, members, activity, slots] = await Promise.all([
      pool.query('SELECT * FROM meetup_runs WHERE id = $1', [req.params.id]),
      pool.query(`
        SELECT m.*, payment.status AS payment_status, payment.deadline_at AS payment_deadline_at,
          payment.paid_at AS payment_paid_at, payment.notes AS payment_notes,
          quiz.passed_at AS quiz_passed_at,
          feedback.requested_options AS feedback_options, feedback.submitted_at AS feedback_submitted_at,
          latest.email_type AS latest_email_type, latest.response_status AS latest_response_status,
          latest.deadline_at AS latest_deadline_at, latest.responded_at AS latest_responded_at
        FROM meetup_run_members m
        LEFT JOIN meetup_run_payments payment ON payment.run_id = m.run_id AND payment.member_id = m.id
        LEFT JOIN meetup_run_quiz_access quiz ON quiz.run_id = m.run_id AND quiz.member_id = m.id
        LEFT JOIN meetup_run_feedback_requests feedback ON feedback.run_id = m.run_id AND feedback.member_id = m.id
        LEFT JOIN LATERAL (
          SELECT email_type, response_status, deadline_at, responded_at
          FROM meetup_run_invitations i WHERE i.member_id = m.id
          ORDER BY i.created_at DESC LIMIT 1
        ) latest ON TRUE
        WHERE m.run_id = $1 ORDER BY m.candidate_rank NULLS LAST, m.id
      `, [req.params.id]),
      pool.query('SELECT * FROM meetup_run_activity WHERE run_id = $1 ORDER BY created_at DESC LIMIT 100', [req.params.id]),
      pool.query('SELECT id, slot_at FROM meetup_run_time_slots WHERE run_id = $1 ORDER BY slot_at', [req.params.id])
    ]);
    if (!run.rows.length) return res.status(404).json({ error: 'Run not found.' });
    const venuePreferenceTally = { bar: 0, cafe: 0, bouldering: 0, park: 0, notProvided: 0 };
    for (const member of members.rows.filter(row => ['accepted', 'confirmed'].includes(row.seat_status))) {
      const category = venueCategory(member.venue_preference);
      if (category) venuePreferenceTally[category]++;
      else venuePreferenceTally.notProvided++;
    }
    res.json({ run: run.rows[0], members: members.rows, activity: activity.rows, slots: slots.rows, venuePreferenceTally });
  } catch (error) {
    console.error('Error loading meetup run:', error);
    res.status(500).json({ error: 'Failed to load meetup run' });
  }
});

app.put('/api/meetup-runs/:id/attendance', requireAuth, async (req, res) => {
  const updates = req.body?.members;
  if (!Array.isArray(updates) || updates.length > 8 || updates.some(row =>
    !Number.isInteger(Number(row.memberId)) || (row.attended !== true && row.attended !== false && row.attended !== null))) {
    return res.status(400).json({ error: 'Provide up to eight confirmed run members and an attendance value (yes, no, or unknown).' });
  }
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const run = await client.query('SELECT current_step FROM meetup_runs WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!run.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Run not found.' }); }
    if (!['event_complete', 'follow_up', 'complete'].includes(run.rows[0].current_step)) {
      await client.query('ROLLBACK'); return res.status(409).json({ error: 'Attendance can be recorded after the event is complete.' });
    }
    let updated = 0;
    for (const row of updates) {
      const result = await client.query(`
        UPDATE meetup_run_members SET attended = $3, updated_at = NOW()
        WHERE run_id = $1 AND id = $2 AND seat_status = 'confirmed'
      `, [req.params.id, Number(row.memberId), row.attended]);
      updated += result.rowCount;
    }
    await client.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, details)
      VALUES ($1, 'attendance_recorded', $2, $3::jsonb)`, [req.params.id, req.session?.email || 'admin', JSON.stringify({ updated })]);
    await client.query('COMMIT');
    res.json({ success: true, updated });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error recording meetup attendance:', error);
    res.status(500).json({ error: 'Could not save event attendance.' });
  } finally { client.release(); }
});

app.post('/api/meetup-runs/:id/time-slots', requireAuth, async (req, res) => {
  const rawSlots = req.body?.slots;
  if (!Array.isArray(rawSlots) || rawSlots.length < 1 || rawSlots.length > 40) return res.status(400).json({ error: 'Provide between 1 and 40 date/time options.' });
  const slotTimes = rawSlots.map(value => new Date(value));
  if (slotTimes.some(value => Number.isNaN(value.getTime()) || value.getTime() <= Date.now())) return res.status(400).json({ error: 'Each date/time option must be a valid future date.' });
  if (new Set(slotTimes.map(value => value.toISOString())).size !== slotTimes.length) return res.status(400).json({ error: 'Duplicate date/time options were provided.' });
  try {
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const run = await client.query('SELECT status FROM meetup_runs WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!run.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Run not found.' }); }
      if (run.rows[0].status !== 'draft') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Date/time options can only be edited while the run is a draft.' }); }
      const invitationCount = await client.query('SELECT COUNT(*)::int AS count FROM meetup_run_invitations WHERE run_id = $1', [req.params.id]);
      if (invitationCount.rows[0].count) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Date/time options are locked after response links have been created.' }); }
      const inserted = await client.query(`
        INSERT INTO meetup_run_time_slots (run_id, slot_at)
        SELECT $1, slot_value FROM UNNEST($2::timestamptz[]) AS slot_rows(slot_value)
        ON CONFLICT (run_id, slot_at) DO NOTHING RETURNING id, slot_at
      `, [req.params.id, slotTimes.map(value => value.toISOString())]);
      await client.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, details) VALUES ($1, 'time_slots_saved', 'admin', $2::jsonb)`, [req.params.id, JSON.stringify({ addedCount: inserted.rowCount })]);
      await client.query('COMMIT');
      res.status(201).json({ slots: inserted.rows, addedCount: inserted.rowCount });
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  } catch (error) {
    console.error('Error saving meetup run time slots:', error);
    res.status(500).json({ error: 'Failed to save date/time options.' });
  }
});

app.get('/api/meetup-email-templates', requireAuth, async (req, res) => {
  try {
    const result = await getPool().query(`
      SELECT DISTINCT ON (email_type) email_type, version, subject, body_text, status, updated_at
      FROM meetup_email_templates ORDER BY email_type, version DESC
    `);
    res.json({ templates: result.rows });
  } catch (error) {
    console.error('Error loading meetup email templates:', error);
    res.status(500).json({ error: 'Could not load email templates.' });
  }
});

app.put('/api/meetup-email-templates/:emailType', requireAuth, async (req, res) => {
  const { emailType } = req.params;
  const { subject, bodyText, status = 'draft' } = req.body || {};
  if (!/^email(?:[1-9]|10|11)$/.test(emailType)) return res.status(400).json({ error: 'Choose Email 1 through Email 11.' });
  if (typeof subject !== 'string' || typeof bodyText !== 'string' || !['draft', 'approved'].includes(status)) {
    return res.status(400).json({ error: 'Provide a subject, plain-text body, and draft or approved status.' });
  }
  if (status === 'approved' && (!subject.trim() || !bodyText.trim() || /placeholder|subject to be defined/i.test(`${subject}\n${bodyText}`))) {
    return res.status(400).json({ error: 'An approved template needs final subject and body copy; placeholder text cannot be approved.' });
  }
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const latest = await client.query('SELECT COALESCE(MAX(version), 0)::int AS version FROM meetup_email_templates WHERE email_type = $1 FOR UPDATE', [emailType]);
    const version = latest.rows[0].version + 1;
    if (status === 'approved') await client.query("UPDATE meetup_email_templates SET status = 'retired' WHERE email_type = $1 AND status = 'approved'", [emailType]);
    const saved = await client.query(`
      INSERT INTO meetup_email_templates (email_type, version, subject, body_text, status)
      VALUES ($1, $2, $3, $4, $5) RETURNING email_type, version, subject, body_text, status, updated_at
    `, [emailType, version, subject.trim(), bodyText.trim(), status]);
    await client.query('COMMIT');
    res.status(201).json({ template: saved.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error saving meetup email template:', error);
    res.status(500).json({ error: 'Could not save email template.' });
  } finally { client.release(); }
});

app.get('/api/meetup-runs/:id/email-events', requireAuth, async (req, res) => {
  try {
    const result = await getPool().query(`
      SELECT id, event_key, invitation_id, email_type, recipient, template_version, status,
        provider_message_id, attempt_count, last_error, created_at, sent_at, updated_at
      FROM meetup_email_outbox WHERE run_id = $1 ORDER BY created_at DESC
    `, [req.params.id]);
    res.json({ events: result.rows });
  } catch (error) {
    console.error('Error loading meetup email events:', error);
    res.status(500).json({ error: 'Could not load email history.' });
  }
});

app.post('/api/meetup-runs/:id/email-events/:eventId/retry', requireAuth, async (req, res) => {
  if (!process.env.MAKE_EMAIL_WEBHOOK_URL || !process.env.MAKE_EMAIL_WEBHOOK_SECRET) {
    return res.status(503).json({ error: 'Make email delivery is not configured on the server.' });
  }
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT * FROM meetup_email_outbox WHERE id = $1 AND run_id = $2 FOR UPDATE', [req.params.eventId, req.params.id]);
    if (!result.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Email event not found for this run.' }); }
    const event = result.rows[0];
    if (!['queued', 'failed'].includes(event.status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `Only queued or failed events can be retried; this event is ${event.status}.` });
    }
    let payload;
    try { payload = decryptEmailPayload(event.encrypted_payload, process.env.MAKE_EMAIL_WEBHOOK_SECRET); }
    catch { payload = decryptEmailPayload(event.encrypted_payload, sessionSecret); }
    await client.query("UPDATE meetup_email_outbox SET status = 'queued', last_error = NULL, updated_at = NOW() WHERE id = $1", [event.id]);
    await client.query(`INSERT INTO meetup_run_activity (run_id, participant_email, action_type, actor, details) VALUES ($1,$2,'email_retry_requested','admin',$3::jsonb)`, [event.run_id, event.recipient, JSON.stringify({ eventId: event.id, emailType: event.email_type, previousStatus: event.status, attempt: event.attempt_count + 1 })]);
    await client.query('COMMIT');
    const delivery = await dispatchMakeEmailEvents([payload]);
    res.json({ success: delivery.accepted === 1, delivery, eventId: event.id, message: delivery.accepted === 1 ? 'Retry accepted by Make; awaiting its delivery callback.' : (delivery.reason || 'Make did not accept the retry.') });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error retrying meetup email event:', error);
    res.status(500).json({ error: 'Could not retry this email event.' });
  } finally { client.release(); }
});

app.post('/api/meetup-runs/:id/send-email', requireAuth, async (req, res) => {
  const { invitationId, responseToken } = req.body || {};
  const webhookUrl = process.env.MAKE_EMAIL_WEBHOOK_URL;
  const webhookSecret = process.env.MAKE_EMAIL_WEBHOOK_SECRET;
  if (!webhookUrl || !webhookSecret) return res.status(503).json({ error: 'Make email delivery is not configured. Add MAKE_EMAIL_WEBHOOK_URL and MAKE_EMAIL_WEBHOOK_SECRET on the server first.' });
  if (typeof invitationId !== 'string' || typeof responseToken !== 'string' || responseToken.length < 20) {
    return res.status(400).json({ error: 'Choose an invitation and provide its personal response token.' });
  }
  const client = await getPool().connect();
  let outboxId;
  let payload;
  try {
    await client.query('BEGIN');
    const result = await client.query(`
      SELECT i.id, i.run_id, i.email_type, i.round, i.token_hash, i.sent_at, i.revoked_at, i.fixed_slot_id,
        m.participant_email, m.seat_status, r.name AS run_name, r.status AS run_status,
        t.version AS template_version, t.subject, t.body_text
      FROM meetup_run_invitations i
      JOIN meetup_run_members m ON m.id = i.member_id
      JOIN meetup_runs r ON r.id = i.run_id
      JOIN LATERAL (
        SELECT version, subject, body_text FROM meetup_email_templates
        WHERE email_type = i.email_type AND status = 'approved' ORDER BY version DESC LIMIT 1
      ) t ON TRUE
      WHERE i.id = $1 AND i.run_id = $2 FOR UPDATE OF i
    `, [invitationId, req.params.id]);
    if (!result.rows.length) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Invitation not found or its email template has not been approved.' }); }
    const row = result.rows[0];
    const tokenHash = crypto.createHash('sha256').update(responseToken).digest('hex');
    if (!safeEqualSecret(tokenHash, row.token_hash.trim())) { await client.query('ROLLBACK'); return res.status(403).json({ error: 'Response token does not match this invitation.' }); }
    if (row.run_status !== 'active' || row.revoked_at || row.sent_at) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This run is inactive or this invitation has already been sent/revoked.' }); }
    const optedOut = await client.query('SELECT 1 FROM participant_invitation_preferences WHERE LOWER(participant_email) = LOWER($1)', [row.participant_email]);
    if (optedOut.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This participant is unsubscribed from future invitations.' }); }
    const eventKey = `meetup:${row.run_id}:${row.id}:${row.email_type}:${row.round}`;
    const prior = await client.query('SELECT id, status FROM meetup_email_outbox WHERE event_key = $1', [eventKey]);
    if (prior.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: `This email event already exists (${prior.rows[0].status}); it will not be sent twice.` }); }
    const base = `${req.protocol}://${req.get('host')}/meetup-response?token=${encodeURIComponent(responseToken)}`;
    const variables = {
      participantEmail: row.participant_email,
      runName: row.run_name,
      emailType: row.email_type,
      responseUrl: base,
      declineUrl: `${base}&action=decline`,
      acceptUrl: `${base}&action=accept`,
      unsubscribeUrl: base
    };
    const render = value => String(value).replace(/{{\s*([A-Za-z][A-Za-z0-9]*)\s*}}/g, (match, key) => variables[key] ?? match);
    outboxId = uuidv4();
    payload = {
      eventId: outboxId, eventKey, runId: row.run_id, invitationId: row.id,
      emailType: row.email_type, templateVersion: row.template_version,
      recipient: row.participant_email, subject: render(row.subject), bodyText: render(row.body_text),
      links: { response: variables.responseUrl, decline: variables.declineUrl, accept: variables.acceptUrl, unsubscribe: variables.unsubscribeUrl }
    };
    await client.query(`
      INSERT INTO meetup_email_outbox (id, event_key, run_id, invitation_id, email_type, recipient, template_version, encrypted_payload)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `, [outboxId, eventKey, row.run_id, row.id, row.email_type, row.participant_email, row.template_version, encryptEmailPayload(payload, webhookSecret)]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error preparing meetup email:', error);
    return res.status(500).json({ error: 'Could not prepare this email.' });
  } finally { client.release(); }

  await getPool().query("UPDATE meetup_email_outbox SET status = 'sending', attempt_count = attempt_count + 1, updated_at = NOW() WHERE id = $1", [outboxId]);
  const body = JSON.stringify(payload);
  const signature = crypto.createHmac('sha256', webhookSecret).update(body).digest('hex');
  try {
    const response = await fetch(webhookUrl, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${webhookSecret}`, 'x-duck-event-signature': signature },
      body, signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error(`Make webhook responded with HTTP ${response.status}`);
    res.status(202).json({ eventId: outboxId, message: 'Email event sent to Make. The invitation deadline starts only when Make confirms a successful provider send.' });
  } catch (error) {
    await getPool().query("UPDATE meetup_email_outbox SET status = 'failed', attempt_count = attempt_count + 1, last_error = $2, updated_at = NOW() WHERE id = $1", [outboxId, String(error.message).slice(0, 1000)]).catch(() => {});
    console.error('Error dispatching meetup email through Make:', error.message);
    res.status(502).json({ eventId: outboxId, error: 'Make did not accept the email event. Check Make run history before attempting any manual resend.' });
  }
});

app.post('/api/integrations/make/email-result', async (req, res) => {
  const callbackSecret = process.env.MAKE_EMAIL_CALLBACK_SECRET || process.env.MAKE_EMAIL_WEBHOOK_SECRET;
  const authorization = req.get('authorization') || '';
  if (!callbackSecret || !safeEqualSecret(authorization, `Bearer ${callbackSecret}`)) return res.status(401).json({ error: 'Unauthorized callback.' });
  const { eventId, result, providerMessageId, error: providerError } = req.body || {};
  if (typeof eventId !== 'string' || !['sent', 'delivered', 'failed', 'bounced'].includes(result)) {
    return res.status(400).json({ error: 'Provide an event ID and a sent, delivered, failed, or bounced result.' });
  }
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const outbox = await client.query('SELECT * FROM meetup_email_outbox WHERE id = $1 FOR UPDATE', [eventId]);
    if (!outbox.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Email event not found.' }); }
    const event = outbox.rows[0];
    if (event.status === 'delivered' || event.status === 'bounced' || event.status === 'failed') {
      await client.query('COMMIT');
      return res.json({ success: true, duplicate: true, status: event.status });
    }
    const newStatus = result === 'sent' && event.status === 'delivered' ? 'delivered' : result;
    await client.query(`
      UPDATE meetup_email_outbox SET status = $2, provider_message_id = COALESCE($3, provider_message_id),
        sent_at = CASE WHEN $2 IN ('sent','delivered') THEN COALESCE(sent_at, NOW()) ELSE sent_at END,
        last_error = CASE WHEN $2 IN ('failed','bounced') THEN LEFT($4, 1000) ELSE NULL END,
        updated_at = NOW() WHERE id = $1
    `, [eventId, newStatus, providerMessageId || null, String(providerError || '')]);
    if ((result === 'sent' || result === 'delivered') && event.email_type === 'email4') {
      await client.query(`
        INSERT INTO meetup_run_payments (run_id, member_id, status, deadline_at)
        SELECT $1, i.member_id, 'pending', NOW() + INTERVAL '24 hours'
        FROM meetup_run_invitations i WHERE i.id = $2
        ON CONFLICT (run_id, member_id) DO UPDATE SET
          deadline_at = COALESCE(meetup_run_payments.deadline_at, EXCLUDED.deadline_at),
          updated_at = NOW()
      `, [event.run_id, event.invitation_id]);
      await client.query(`INSERT INTO meetup_run_activity (run_id, participant_email, action_type, actor, details) VALUES ($1, $2, 'payment_request_sent', 'make', $3::jsonb)`, [event.run_id, event.recipient, JSON.stringify({ eventId, deadlineHours: 24, result: newStatus })]);
    } else if (result === 'sent' || result === 'delivered') {
      if (event.email_type === 'email9') {
        await client.query('UPDATE meetup_run_invitations SET reminder_sent_at = COALESCE(reminder_sent_at, NOW()) WHERE id = $1', [event.invitation_id]);
      }
      const sent = await client.query(`
        UPDATE meetup_run_invitations SET sent_at = COALESCE(sent_at, NOW()),
          deadline_at = COALESCE(deadline_at, NOW() + CASE WHEN email_type = 'email1' THEN INTERVAL '48 hours' ELSE INTERVAL '24 hours' END),
          expires_at = COALESCE(expires_at, NOW() + CASE WHEN email_type = 'email1' THEN INTERVAL '48 hours' ELSE INTERVAL '24 hours' END + INTERVAL '30 days')
        WHERE id = $1 AND revoked_at IS NULL RETURNING member_id, run_id, email_type, sent_at
      `, [event.invitation_id]);
      if (sent.rowCount) {
        await client.query('UPDATE meetup_run_members SET response_deadline = (SELECT deadline_at FROM meetup_run_invitations WHERE id = $2), updated_at = NOW() WHERE id = $1', [sent.rows[0].member_id, event.invitation_id]);
        if (sent.rows[0].email_type === 'email1') {
          await client.query(`UPDATE meetup_runs SET initial_voting_deadline = COALESCE(initial_voting_deadline, $2 + INTERVAL '48 hours'), current_step = 'awaiting_initial_responses', updated_at = NOW() WHERE id = $1`, [sent.rows[0].run_id, sent.rows[0].sent_at]);
        }
        await client.query(`INSERT INTO meetup_run_activity (run_id, participant_email, action_type, actor, details) VALUES ($1, $2, 'email_provider_result', 'make', $3::jsonb)`, [event.run_id, event.recipient, JSON.stringify({ eventId, emailType: event.email_type, result: newStatus, providerMessageId: providerMessageId || null })]);
      }
    } else {
      await client.query(`INSERT INTO meetup_run_activity (run_id, participant_email, action_type, actor, details) VALUES ($1, $2, 'email_provider_result', 'make', $3::jsonb)`, [event.run_id, event.recipient, JSON.stringify({ eventId, emailType: event.email_type, result: newStatus, providerMessageId: providerMessageId || null, error: String(providerError || '').slice(0, 500) })]);
    }
    await client.query('COMMIT');
    res.json({ success: true, status: newStatus });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error recording Make email callback:', error);
    res.status(500).json({ error: 'Could not record email result.' });
  } finally { client.release(); }
});

app.post('/api/integrations/make/process-meetup-deadlines', async (req, res) => {
  const callbackSecret = process.env.MAKE_EMAIL_CALLBACK_SECRET || process.env.MAKE_EMAIL_WEBHOOK_SECRET;
  const authorization = req.get('authorization') || '';
  if (!callbackSecret || !safeEqualSecret(authorization, `Bearer ${callbackSecret}`)) return res.status(401).json({ error: 'Unauthorized scheduler request.' });
  if (!process.env.MAKE_EMAIL_WEBHOOK_URL || !process.env.MAKE_EMAIL_WEBHOOK_SECRET) return res.status(503).json({ error: 'Make email delivery is not configured.' });
  const client = await getPool().connect();
  const events = [];
  const outcomes = [];
  const baseOrigin = process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
  try {
    await client.query('BEGIN');
    const lock = await client.query("SELECT pg_try_advisory_xact_lock(hashtext('duck-meetup-deadline-runner')) AS locked");
    if (!lock.rows[0].locked) { await client.query('ROLLBACK'); return res.json({ success: true, skipped: true, message: 'Another deadline pass is already running.' }); }
    const runRows = await client.query(`
      SELECT * FROM meetup_runs
      WHERE status = 'active' AND current_step IN ('awaiting_initial_responses', 'filling_group', 'payment_pending', 'venue_confirmed', 'event_ready', 'event_complete', 'follow_up')
      ORDER BY initial_voting_deadline NULLS LAST, created_at FOR UPDATE SKIP LOCKED
    `);
    const now = new Date();
    for (const run of runRows.rows) {
      // Email 9: one reminder per unanswered invitation during the final 12 hours.
      const reminders = await client.query(`
        SELECT i.id, i.email_type, i.round, i.token_ciphertext, i.deadline_at, i.reminder_sent_at,
          m.participant_email
        FROM meetup_run_invitations i JOIN meetup_run_members m ON m.id = i.member_id
        WHERE i.run_id = $1 AND i.sent_at IS NOT NULL AND i.response_status = 'pending'
          AND i.deadline_at > $2 AND i.deadline_at <= $2 + INTERVAL '12 hours'
          AND i.reminder_sent_at IS NULL AND i.token_ciphertext IS NOT NULL
        ORDER BY i.deadline_at FOR UPDATE OF i SKIP LOCKED
      `, [run.id, now]);
      for (const invitation of reminders.rows) {
        try {
          const token = decryptEmailPayload(invitation.token_ciphertext, sessionSecret).token;
          const payload = await buildEmailEvent(client, {
            run, invitation, emailType: 'email9', token, recipient: invitation.participant_email,
            eventKey: `reminder:${invitation.id}`,
            baseOrigin,
            extra: { deadlineAt: invitation.deadline_at, originalEmailType: invitation.email_type }
          });
          if (payload) events.push(payload);
        } catch (error) {
          outcomes.push({ runId: run.id, action: 'reminder_blocked', reason: String(error.message).slice(0, 200) });
        }
      }

      // Expired Email 2 attempts free the single-at-a-time replacement queue.
      const expiredVotes = await client.query(`
        UPDATE meetup_run_invitations SET response_status = 'expired'
        WHERE run_id = $1 AND email_type = 'email2' AND sent_at IS NOT NULL
          AND response_status = 'pending' AND deadline_at <= $2
        RETURNING member_id, id
      `, [run.id, now]);
      for (const expired of expiredVotes.rows) {
        await client.query("UPDATE meetup_run_members SET seat_status = 'declined', updated_at = NOW() WHERE id = $1 AND seat_status <> 'accepted'", [expired.member_id]);
        await client.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, details) VALUES ($1, 'invitation_deadline_expired', 'automation', $2::jsonb)`, [run.id, JSON.stringify({ invitationId: expired.id, emailType: 'email2' })]);
      }
      const expiredFixedInvites = await client.query(`
        UPDATE meetup_run_invitations SET response_status = 'expired'
        WHERE run_id = $1 AND email_type = 'email3' AND sent_at IS NOT NULL
          AND response_status = 'pending' AND deadline_at <= $2
        RETURNING member_id, id
      `, [run.id, now]);
      for (const expired of expiredFixedInvites.rows) {
        await client.query("UPDATE meetup_run_members SET seat_status = 'declined', updated_at = NOW() WHERE id = $1 AND seat_status <> 'accepted'", [expired.member_id]);
        await client.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, details) VALUES ($1, 'invitation_deadline_expired', 'automation', $2::jsonb)`, [run.id, JSON.stringify({ invitationId: expired.id, emailType: 'email3' })]);
      }

      if (run.current_step === 'awaiting_initial_responses' && run.initial_voting_deadline && new Date(run.initial_voting_deadline) <= now) {
        const winner = await client.query(`
          SELECT v.slot_id, s.slot_at, COUNT(DISTINCT i.member_id)::int AS vote_count
          FROM meetup_run_votes v JOIN meetup_run_invitations i ON i.id = v.invitation_id
          JOIN meetup_run_time_slots s ON s.id = v.slot_id
          WHERE i.run_id = $1 AND i.email_type IN ('email1', 'email2')
            AND i.sent_at IS NOT NULL AND i.response_status = 'responded'
          GROUP BY v.slot_id, s.slot_at HAVING COUNT(DISTINCT i.member_id) >= 4
          ORDER BY vote_count DESC, s.slot_at ASC LIMIT 1
        `, [run.id]);
        if (!winner.rowCount) {
          const noResponses = await client.query(`
            UPDATE meetup_run_invitations SET response_status = 'expired'
            WHERE run_id = $1 AND email_type IN ('email1','email2') AND sent_at IS NOT NULL AND response_status = 'pending'
            RETURNING id, member_id, email_type
          `, [run.id]);
          for (const invitation of noResponses.rows) {
            await client.query(`INSERT INTO meetup_run_activity (run_id, participant_email, action_type, actor, details) SELECT $1, participant_email, 'participant_did_not_respond', 'automation', $2::jsonb FROM meetup_run_members WHERE id = $3`, [run.id, JSON.stringify({ invitationId: invitation.id, emailType: invitation.email_type, deadlineAt: run.initial_voting_deadline }), invitation.member_id]);
          }
          await client.query("UPDATE meetup_runs SET status = 'failed', current_step = 'failed_no_time_quorum', automation_processed_at = NOW(), updated_at = NOW() WHERE id = $1", [run.id]);
          await client.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, details) VALUES ($1, 'run_failed_no_time_quorum', 'automation', $2::jsonb)`, [run.id, JSON.stringify({ minimumVotes: 4, closedAt: now.toISOString() })]);
          outcomes.push({ runId: run.id, action: 'run_failed_no_time_quorum' });
        } else {
          const slotId = winner.rows[0].slot_id;
          await client.query("UPDATE meetup_runs SET selected_slot_id = $2, current_step = 'filling_group', automation_processed_at = NOW(), updated_at = NOW() WHERE id = $1", [run.id, slotId]);
          await client.query(`
            UPDATE meetup_run_members m SET seat_status = 'accepted', updated_at = NOW()
            WHERE m.run_id = $1 AND EXISTS (
              SELECT 1 FROM meetup_run_votes v JOIN meetup_run_invitations i ON i.id = v.invitation_id
              WHERE i.member_id = m.id AND i.run_id = $1 AND i.email_type IN ('email1','email2')
                AND i.response_status = 'responded' AND v.slot_id = $2
            )
          `, [run.id, slotId]);
          const noResponses = await client.query(`
            UPDATE meetup_run_invitations SET response_status = 'expired'
            WHERE run_id = $1 AND email_type IN ('email1','email2') AND sent_at IS NOT NULL AND response_status = 'pending'
            RETURNING id, member_id, email_type
          `, [run.id]);
          for (const invitation of noResponses.rows) {
            await client.query(`INSERT INTO meetup_run_activity (run_id, participant_email, action_type, actor, details) SELECT $1, participant_email, 'participant_did_not_respond', 'automation', $2::jsonb FROM meetup_run_members WHERE id = $3`, [run.id, JSON.stringify({ invitationId: invitation.id, emailType: invitation.email_type, deadlineAt: run.initial_voting_deadline }), invitation.member_id]);
          }
          await client.query(`
            UPDATE meetup_run_members m SET seat_status = 'declined', updated_at = NOW()
            WHERE m.run_id = $1 AND m.seat_status IN ('candidate','invited') AND EXISTS (
              SELECT 1 FROM meetup_run_invitations i WHERE i.member_id = m.id AND i.run_id = $1 AND i.email_type IN ('email1','email2')
            ) AND NOT EXISTS (
              SELECT 1 FROM meetup_run_votes v JOIN meetup_run_invitations i ON i.id = v.invitation_id
              WHERE i.member_id = m.id AND i.run_id = $1 AND v.slot_id = $2
            )
          `, [run.id, slotId]);
          await client.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, details) VALUES ($1, 'time_slot_selected', 'automation', $2::jsonb)`, [run.id, JSON.stringify({ slotId: Number(slotId), slotAt: winner.rows[0].slot_at, voteCount: winner.rows[0].vote_count, tieBreak: 'earliest_chronological' })]);
          outcomes.push({ runId: run.id, action: 'time_slot_selected', slotId: Number(slotId), voteCount: winner.rows[0].vote_count });
        }
      }

      // After a quorum is fixed, invite only one replacement to that exact slot at a time.
      if (run.current_step === 'filling_group' || (run.current_step === 'awaiting_initial_responses' && run.initial_voting_deadline && new Date(run.initial_voting_deadline) <= now)) {
        const latestRun = await client.query('SELECT * FROM meetup_runs WHERE id = $1 FOR UPDATE', [run.id]);
        const current = latestRun.rows[0];
        if (current.current_step === 'filling_group') {
          const accepted = await client.query("SELECT COUNT(*)::int AS count FROM meetup_run_members WHERE run_id = $1 AND seat_status IN ('accepted','confirmed')", [run.id]);
          if (accepted.rows[0].count >= 8) {
            await client.query("UPDATE meetup_runs SET current_step = 'payment_pending', updated_at = NOW() WHERE id = $1", [run.id]);
            await client.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, details) VALUES ($1, 'eight_participants_accepted', 'automation', '{"next":"payment_pending"}'::jsonb)`, [run.id]);
            outcomes.push({ runId: run.id, action: 'eight_participants_accepted' });
          } else {
            const active = await client.query(`
              SELECT 1 FROM meetup_run_invitations WHERE run_id = $1 AND email_type = 'email3'
                AND revoked_at IS NULL AND response_status = 'pending' AND sent_at IS NOT NULL AND deadline_at > $2 LIMIT 1
            `, [run.id, now]);
            const staged = await client.query(`
              SELECT 1 FROM meetup_run_invitations i JOIN meetup_email_outbox o ON o.invitation_id = i.id
              WHERE i.run_id = $1 AND i.email_type = 'email3' AND o.status IN ('queued','sending') LIMIT 1
            `, [run.id]);
            if (!active.rowCount && !staged.rowCount) {
              const next = await client.query(`
                SELECT m.* FROM meetup_run_members m
                WHERE m.run_id = $1 AND m.seat_role = 'replacement' AND m.seat_status = 'candidate'
                  AND NOT EXISTS (SELECT 1 FROM meetup_run_invitations i WHERE i.member_id = m.id AND i.email_type = 'email3')
                  AND NOT EXISTS (SELECT 1 FROM participant_invitation_preferences p WHERE LOWER(p.participant_email) = LOWER(m.participant_email))
                ORDER BY m.candidate_rank LIMIT 1 FOR UPDATE OF m SKIP LOCKED
              `, [run.id]);
              if (next.rowCount) {
                const member = next.rows[0];
                const template = await client.query("SELECT 1 FROM meetup_email_templates WHERE email_type = 'email3' AND status = 'approved' LIMIT 1");
                if (template.rowCount) {
                  const token = crypto.randomBytes(32).toString('base64url');
                  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
                  const invitationId = uuidv4();
                  const round = await client.query("SELECT COALESCE(MAX(round),0)::int + 1 AS round FROM meetup_run_invitations WHERE member_id = $1 AND email_type = 'email3'", [member.id]);
                  await client.query(`INSERT INTO meetup_run_invitations (id, run_id, member_id, email_type, round, token_hash, token_ciphertext, fixed_slot_id) VALUES ($1,$2,$3,'email3',$4,$5,$6,$7)`, [invitationId, run.id, member.id, round.rows[0].round, tokenHash, encryptEmailPayload({ token }, sessionSecret), current.selected_slot_id]);
                  await client.query("UPDATE meetup_run_members SET seat_status = 'invited', updated_at = NOW() WHERE id = $1", [member.id]);
                  const invitation = { id: invitationId };
                  const payload = await buildEmailEvent(client, { run: current, invitation, emailType: 'email3', token, recipient: member.participant_email, eventKey: `email3:${invitationId}`, baseOrigin, extra: { fixedSlotId: Number(current.selected_slot_id) } });
                  if (payload) events.push(payload);
                  await client.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, participant_email, details) VALUES ($1, 'replacement_email3_queued', 'automation', $2, $3::jsonb)`, [run.id, member.participant_email, JSON.stringify({ invitationId, slotId: Number(current.selected_slot_id), deadlineHours: 24 })]);
                  outcomes.push({ runId: run.id, action: 'replacement_email3_queued', participantEmail: member.participant_email });
                }
              } else {
                outcomes.push({ runId: run.id, action: 'replacement_queue_empty', acceptedCount: accepted.rows[0].count });
              }
            }
          }
        }
      }

      // During the original vote window, each vacancy from a decline gets one Email 2 candidate at a time.
      const currentStepResult = await client.query('SELECT current_step, initial_voting_deadline FROM meetup_runs WHERE id = $1', [run.id]);
      const currentStep = currentStepResult.rows[0];
      if (currentStep.current_step === 'awaiting_initial_responses' && currentStep.initial_voting_deadline && new Date(currentStep.initial_voting_deadline) > now) {
        const initialDeclines = await client.query("SELECT COUNT(*)::int AS count FROM meetup_run_members WHERE run_id = $1 AND seat_role = 'initial' AND seat_status = 'declined'", [run.id]);
        const filledByEmail2 = await client.query(`
          SELECT COUNT(DISTINCT i.member_id)::int AS count FROM meetup_run_invitations i
          WHERE i.run_id = $1 AND i.email_type = 'email2' AND i.response_status = 'responded'
        `, [run.id]);
        const pendingEmail2 = await client.query(`
          SELECT COUNT(*)::int AS count FROM meetup_run_invitations WHERE run_id = $1 AND email_type = 'email2'
            AND revoked_at IS NULL AND ((sent_at IS NULL AND response_status = 'pending') OR (sent_at IS NOT NULL AND response_status = 'pending' AND deadline_at > $2))
        `, [run.id, now]);
        const openEmail2 = await client.query(`SELECT 1 FROM meetup_run_invitations WHERE run_id = $1 AND email_type = 'email2' AND response_status = 'pending' AND (sent_at IS NULL OR deadline_at > $2) LIMIT 1`, [run.id, now]);
        const vacancyCount = Math.max(0, initialDeclines.rows[0].count - filledByEmail2.rows[0].count - pendingEmail2.rows[0].count);
        if (vacancyCount > 0 && !openEmail2.rowCount) {
          const next = await client.query(`
            SELECT m.* FROM meetup_run_members m
            WHERE m.run_id = $1 AND m.seat_role = 'replacement' AND m.seat_status = 'candidate'
              AND NOT EXISTS (SELECT 1 FROM meetup_run_invitations i WHERE i.member_id = m.id AND i.email_type = 'email2')
              AND NOT EXISTS (SELECT 1 FROM participant_invitation_preferences p WHERE LOWER(p.participant_email) = LOWER(m.participant_email))
            ORDER BY m.candidate_rank LIMIT 1 FOR UPDATE OF m SKIP LOCKED
          `, [run.id]);
          if (next.rowCount) {
            const template = await client.query("SELECT 1 FROM meetup_email_templates WHERE email_type = 'email2' AND status = 'approved' LIMIT 1");
            if (template.rowCount) {
              const member = next.rows[0];
              const token = crypto.randomBytes(32).toString('base64url');
              const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
              const invitationId = uuidv4();
              const round = await client.query("SELECT COALESCE(MAX(round),0)::int + 1 AS round FROM meetup_run_invitations WHERE member_id = $1 AND email_type = 'email2'", [member.id]);
              await client.query(`INSERT INTO meetup_run_invitations (id, run_id, member_id, email_type, round, token_hash, token_ciphertext) VALUES ($1,$2,$3,'email2',$4,$5,$6)`, [invitationId, run.id, member.id, round.rows[0].round, tokenHash, encryptEmailPayload({ token }, sessionSecret)]);
              await client.query("UPDATE meetup_run_members SET seat_status = 'invited', updated_at = NOW() WHERE id = $1", [member.id]);
              const payload = await buildEmailEvent(client, { run, invitation: { id: invitationId }, emailType: 'email2', token, recipient: member.participant_email, eventKey: `email2:${invitationId}`, baseOrigin });
              if (payload) events.push(payload);
              await client.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, participant_email, details) VALUES ($1, 'replacement_email2_queued', 'automation', $2, $3::jsonb)`, [run.id, member.participant_email, JSON.stringify({ invitationId, deadlineHours: 24, countsTowardInitialVoteUntil: currentStep.initial_voting_deadline })]);
              outcomes.push({ runId: run.id, action: 'replacement_email2_queued', participantEmail: member.participant_email });
            }
          }
        }
      }

      // Email 4 starts the manual 24-hour payment clock only after Make confirms delivery.
      const stepNow = await client.query('SELECT current_step, selected_slot_id FROM meetup_runs WHERE id = $1', [run.id]);
      if (stepNow.rows[0]?.current_step === 'payment_pending') {
        const unpaidSeats = await client.query(`
          SELECT m.id AS member_id, m.participant_email, i.id AS invitation_id, i.token_ciphertext
          FROM meetup_run_members m
          JOIN LATERAL (SELECT id, token_ciphertext FROM meetup_run_invitations WHERE member_id = m.id AND sent_at IS NOT NULL ORDER BY created_at DESC LIMIT 1) i ON TRUE
          WHERE m.run_id = $1 AND m.seat_status IN ('accepted','confirmed')
            AND NOT EXISTS (SELECT 1 FROM meetup_run_payments p WHERE p.run_id = m.run_id AND p.member_id = m.id AND p.status IN ('paid','cancelled'))
          ORDER BY m.candidate_rank NULLS LAST, m.id
        `, [run.id]);
        for (const seat of unpaidSeats.rows) {
          try {
            const token = decryptEmailPayload(seat.token_ciphertext, sessionSecret).token;
            const payload = await buildEmailEvent(client, { run, invitation: { id: seat.invitation_id }, emailType: 'email4', token, recipient: seat.participant_email, eventKey: `email4:${run.id}:${seat.member_id}`, baseOrigin, extra: { paymentDeadlineHours: 24, paymentInstructions: 'Manual payment instructions to be added by admin.', amount: 'To be defined', currency: 'EUR' } });
            if (payload) {
              await client.query(`INSERT INTO meetup_run_payments (run_id, member_id, status) VALUES ($1,$2,'pending') ON CONFLICT (run_id, member_id) DO NOTHING`, [run.id, seat.member_id]);
              events.push(payload);
              outcomes.push({ runId: run.id, action: 'payment_email4_queued', participantEmail: seat.participant_email });
            }
          } catch (error) { outcomes.push({ runId: run.id, action: 'payment_email4_blocked', reason: String(error.message).slice(0, 200) }); }
        }

        const expiredPayments = await client.query(`
          UPDATE meetup_run_payments SET status = 'cancelled', updated_at = NOW()
          WHERE run_id = $1 AND status IN ('pending','unpaid') AND deadline_at <= $2
          RETURNING member_id, id
        `, [run.id, now]);
        for (const payment of expiredPayments.rows) {
          const member = await client.query('UPDATE meetup_run_members SET seat_status = \'cancelled\', updated_at = NOW() WHERE id = $1 RETURNING participant_email', [payment.member_id]);
          const latestInvitation = await client.query('SELECT id, token_ciphertext FROM meetup_run_invitations WHERE member_id = $1 AND sent_at IS NOT NULL ORDER BY created_at DESC LIMIT 1', [payment.member_id]);
          if (member.rowCount && latestInvitation.rowCount) {
            try {
              const token = decryptEmailPayload(latestInvitation.rows[0].token_ciphertext, sessionSecret).token;
              const payload = await buildEmailEvent(client, { run, invitation: latestInvitation.rows[0], emailType: 'email10', token, recipient: member.rows[0].participant_email, eventKey: `email10:${payment.id}`, baseOrigin, extra: { reason: 'payment_deadline_missed' } });
              if (payload) events.push(payload);
            } catch (error) { outcomes.push({ runId: run.id, action: 'payment_cancellation_email_blocked', reason: String(error.message).slice(0, 200) }); }
          }
          await client.query(`UPDATE meetup_runs SET current_step = 'filling_group', updated_at = NOW() WHERE id = $1`, [run.id]);
          await client.query(`INSERT INTO meetup_run_activity (run_id, participant_email, action_type, actor, details) VALUES ($1, $2, 'payment_deadline_missed', 'automation', $3::jsonb)`, [run.id, member.rows[0]?.participant_email || null, JSON.stringify({ paymentId: payment.id, replacement: 'email3' })]);
          outcomes.push({ runId: run.id, action: 'payment_expired_replacement_needed', paymentId: payment.id });
        }
        const [unpaid, confirmedCount] = await Promise.all([
          client.query("SELECT COUNT(*)::int AS count FROM meetup_run_members m LEFT JOIN meetup_run_payments p ON p.run_id = m.run_id AND p.member_id = m.id WHERE m.run_id = $1 AND m.seat_status IN ('accepted','confirmed') AND COALESCE(p.status, 'pending') <> 'paid'", [run.id]),
          client.query("SELECT COUNT(*)::int AS count FROM meetup_run_members WHERE run_id = $1 AND seat_status IN ('accepted','confirmed')", [run.id])
        ]);
        if (confirmedCount.rows[0].count === 8 && !unpaid.rows[0].count) {
          await client.query("UPDATE meetup_run_members SET seat_status = 'confirmed', updated_at = NOW() WHERE run_id = $1 AND seat_status = 'accepted'", [run.id]);
          await client.query("UPDATE meetup_runs SET current_step = 'venue_pending', updated_at = NOW() WHERE id = $1", [run.id]);
          await client.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, details) VALUES ($1, 'all_payments_recorded', 'automation', '{"next":"venue_pending"}'::jsonb)`, [run.id]);
          outcomes.push({ runId: run.id, action: 'all_payments_recorded' });
        }
      }

      // Keep cancellation notices retryable if Email 10 is still a draft when a deadline expires.
      const cancellationNotices = await client.query(`
        SELECT p.id AS payment_id, m.participant_email, i.id AS invitation_id, i.token_ciphertext
        FROM meetup_run_payments p
        JOIN meetup_run_members m ON m.id = p.member_id
        JOIN LATERAL (SELECT id, token_ciphertext FROM meetup_run_invitations WHERE member_id = m.id AND sent_at IS NOT NULL ORDER BY created_at DESC LIMIT 1) i ON TRUE
        WHERE p.run_id = $1 AND p.status = 'cancelled'
          AND NOT EXISTS (SELECT 1 FROM meetup_email_outbox o WHERE o.event_key = 'email10:' || p.id::text)
      `, [run.id]);
      for (const payment of cancellationNotices.rows) {
        try {
          const token = decryptEmailPayload(payment.token_ciphertext, sessionSecret).token;
          const payload = await buildEmailEvent(client, { run, invitation: payment, emailType: 'email10', token, recipient: payment.participant_email, eventKey: `email10:${payment.payment_id}`, baseOrigin, extra: { reason: 'payment_deadline_missed' } });
          if (payload) events.push(payload);
        } catch (error) { outcomes.push({ runId: run.id, action: 'payment_cancellation_email_blocked', reason: String(error.message).slice(0, 200) }); }
      }

      if (['venue_confirmed', 'event_ready', 'event_complete', 'follow_up'].includes(run.current_step)) {
        const confirmedMembers = await client.query(`
          SELECT m.id AS member_id, m.participant_email, i.id AS invitation_id, i.token_ciphertext AS invitation_token
          FROM meetup_run_members m
          JOIN meetup_run_payments p ON p.run_id = m.run_id AND p.member_id = m.id AND p.status = 'paid'
          JOIN LATERAL (SELECT id, token_ciphertext FROM meetup_run_invitations WHERE member_id = m.id AND sent_at IS NOT NULL ORDER BY created_at DESC LIMIT 1) i ON TRUE
          WHERE m.run_id = $1 AND m.seat_status = 'confirmed'
          ORDER BY m.candidate_rank NULLS LAST, m.id
        `, [run.id]);
        for (const member of confirmedMembers.rows) {
          try {
            let access = await client.query('SELECT token_ciphertext FROM meetup_run_quiz_access WHERE run_id = $1 AND member_id = $2', [run.id, member.member_id]);
            if (!access.rowCount) {
              const quizToken = crypto.randomBytes(32).toString('base64url');
              await client.query(`INSERT INTO meetup_run_quiz_access (run_id, member_id, token_hash, token_ciphertext) VALUES ($1,$2,$3,$4) ON CONFLICT (run_id, member_id) DO NOTHING`, [run.id, member.member_id, crypto.createHash('sha256').update(quizToken).digest('hex'), encryptEmailPayload({ token: quizToken }, sessionSecret)]);
              access = await client.query('SELECT token_ciphertext FROM meetup_run_quiz_access WHERE run_id = $1 AND member_id = $2', [run.id, member.member_id]);
            }
            const quizToken = decryptEmailPayload(access.rows[0].token_ciphertext, sessionSecret).token;
            const inviteToken = decryptEmailPayload(member.invitation_token, sessionSecret).token;
            const slot = await client.query('SELECT slot_at FROM meetup_run_time_slots WHERE id = $1', [run.selected_slot_id]);
            const payload = await buildEmailEvent(client, {
              run, invitation: { id: member.invitation_id }, emailType: 'email5', token: inviteToken,
              recipient: member.participant_email, eventKey: `email5:${run.id}:${member.member_id}`, baseOrigin,
              extra: {
                quizUrl: `${baseOrigin.replace(/\/$/, '')}/quiz?meetupToken=${encodeURIComponent(quizToken)}`,
                venueType: run.venue_type, venueDistrict: run.venue_district, venueName: run.venue_name,
                venueDetails: run.venue_details || '', eventDateTime: slot.rows[0]?.slot_at?.toISOString?.() || String(slot.rows[0]?.slot_at || '')
              }
            });
            if (payload) {
              events.push(payload);
              outcomes.push({ runId: run.id, action: 'email5_queued', participantEmail: member.participant_email });
            }
          } catch (error) { outcomes.push({ runId: run.id, action: 'email5_blocked', reason: String(error.message).slice(0, 200) }); }
        }
      }

      if (['venue_confirmed', 'event_ready', 'event_complete', 'follow_up'].includes(run.current_step)) {
        const eventTimeResult = await client.query('SELECT COALESCE(s.slot_at, r.event_at) AS event_at FROM meetup_runs r LEFT JOIN meetup_run_time_slots s ON s.id = r.selected_slot_id WHERE r.id = $1', [run.id]);
        const eventAt = eventTimeResult.rows[0]?.event_at ? new Date(eventTimeResult.rows[0].event_at) : null;
        if (eventAt && !Number.isNaN(eventAt.getTime())) {
          const eventPlusOneDay = new Date(eventAt.getTime() + 24 * 60 * 60 * 1000);
          const shouldSend = [
            { emailType: 'email6', due: eventAt.getTime() - 24 * 60 * 60 * 1000, until: eventAt.getTime(), condition: now.getTime() >= eventAt.getTime() - 24 * 60 * 60 * 1000 && now.getTime() < eventAt.getTime() },
            { emailType: 'email7', due: eventAt.getTime(), until: eventPlusOneDay.getTime(), condition: now.getTime() >= eventAt.getTime() && now.getTime() < eventPlusOneDay.getTime() },
            { emailType: 'email8', due: eventPlusOneDay.getTime(), until: null, condition: now.getTime() >= eventPlusOneDay.getTime() }
          ].filter(item => item.condition);
          for (const scheduled of shouldSend) {
            const attendees = await client.query(`
              SELECT m.id AS member_id, m.participant_email, i.id AS invitation_id, i.token_ciphertext AS invitation_token
              FROM meetup_run_members m
              JOIN meetup_run_payments p ON p.run_id = m.run_id AND p.member_id = m.id AND p.status = 'paid'
              JOIN LATERAL (SELECT id, token_ciphertext FROM meetup_run_invitations WHERE member_id = m.id AND sent_at IS NOT NULL ORDER BY created_at DESC LIMIT 1) i ON TRUE
              WHERE m.run_id = $1 AND m.seat_status = 'confirmed'
              ORDER BY m.candidate_rank NULLS LAST, m.id
            `, [run.id]);
            for (const attendee of attendees.rows) {
              try {
                const invitationToken = decryptEmailPayload(attendee.invitation_token, sessionSecret).token;
                let extra = { eventDateTime: eventAt.toISOString(), venueName: run.venue_name || '', venueDistrict: run.venue_district || '', venueType: run.venue_type || '' };
                if (scheduled.emailType === 'email8') {
                  let feedback = await client.query('SELECT token_ciphertext FROM meetup_run_feedback_requests WHERE run_id = $1 AND member_id = $2', [run.id, attendee.member_id]);
                  if (!feedback.rowCount) {
                    const feedbackToken = crypto.randomBytes(32).toString('base64url');
                    await client.query(`INSERT INTO meetup_run_feedback_requests (run_id, member_id, token_hash, token_ciphertext) VALUES ($1,$2,$3,$4) ON CONFLICT (run_id, member_id) DO NOTHING`, [run.id, attendee.member_id, crypto.createHash('sha256').update(feedbackToken).digest('hex'), encryptEmailPayload({ token: feedbackToken }, sessionSecret)]);
                    feedback = await client.query('SELECT token_ciphertext FROM meetup_run_feedback_requests WHERE run_id = $1 AND member_id = $2', [run.id, attendee.member_id]);
                  }
                  const feedbackToken = decryptEmailPayload(feedback.rows[0].token_ciphertext, sessionSecret).token;
                  extra = { ...extra, feedbackUrl: `${baseOrigin.replace(/\/$/, '')}/meetup-feedback?token=${encodeURIComponent(feedbackToken)}` };
                }
                const payload = await buildEmailEvent(client, {
                  run, invitation: { id: attendee.invitation_id }, emailType: scheduled.emailType,
                  token: invitationToken, recipient: attendee.participant_email,
                  eventKey: `${scheduled.emailType}:${run.id}:${attendee.member_id}`, baseOrigin, extra
                });
                if (payload) {
                  events.push(payload);
                  await client.query(`INSERT INTO meetup_run_activity (run_id, participant_email, action_type, actor, details) VALUES ($1,$2,$3,'automation',$4::jsonb)`, [run.id, attendee.participant_email, `${scheduled.emailType}_queued`, JSON.stringify({ eventAt: eventAt.toISOString() })]);
                  outcomes.push({ runId: run.id, action: `${scheduled.emailType}_queued`, participantEmail: attendee.participant_email });
                }
              } catch (error) { outcomes.push({ runId: run.id, action: `${scheduled.emailType}_blocked`, reason: String(error.message).slice(0, 200) }); }
            }
          }
          const email8Count = await client.query("SELECT COUNT(DISTINCT recipient)::int AS count FROM meetup_email_outbox WHERE run_id = $1 AND email_type = 'email8'", [run.id]);
          if (email8Count.rows[0].count >= 8 && run.current_step !== 'follow_up') {
            await client.query("UPDATE meetup_runs SET current_step = 'follow_up', updated_at = NOW() WHERE id = $1", [run.id]);
            await client.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, details) VALUES ($1, 'follow_up_started', 'automation', '{"email":"email8"}'::jsonb)`, [run.id]);
          }
        }
      }
      await client.query('UPDATE meetup_runs SET automation_processed_at = NOW() WHERE id = $1', [run.id]);
    }

    // Failed runs still get their Email 11 event once final copy is approved.
    const failedRuns = await client.query("SELECT * FROM meetup_runs WHERE status = 'failed' AND current_step = 'failed_no_time_quorum' ORDER BY updated_at FOR UPDATE SKIP LOCKED");
    for (const run of failedRuns.rows) {
      const invitations = await client.query(`
        SELECT DISTINCT ON (m.id) i.id, i.token_ciphertext, m.id AS member_id, m.participant_email
        FROM meetup_run_invitations i JOIN meetup_run_members m ON m.id = i.member_id
        WHERE i.run_id = $1 AND i.sent_at IS NOT NULL AND i.token_ciphertext IS NOT NULL
        ORDER BY m.id, i.sent_at DESC
      `, [run.id]);
      for (const invitation of invitations.rows) {
        try {
          const token = decryptEmailPayload(invitation.token_ciphertext, sessionSecret).token;
          const payload = await buildEmailEvent(client, { run, invitation, emailType: 'email11', token, recipient: invitation.participant_email, eventKey: `failed-run:${run.id}:${invitation.member_id}`, baseOrigin });
          if (payload) events.push(payload);
        } catch (error) { outcomes.push({ runId: run.id, action: 'failure_notice_blocked', reason: String(error.message).slice(0, 200) }); }
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error processing meetup deadlines:', error);
    return res.status(500).json({ error: 'Could not process meetup deadlines.' });
  } finally { client.release(); }
  const delivery = await dispatchMakeEmailEvents(events);
  res.json({ success: true, queued: events.length, delivery, outcomes });
});

app.post('/api/meetup-runs/:id/payments/:memberId', requireAuth, async (req, res) => {
  const { status, notes } = req.body || {};
  if (!['paid', 'unpaid'].includes(status)) return res.status(400).json({ error: 'Payment status must be paid or unpaid.' });
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const member = await client.query(`SELECT m.id, m.run_id, m.participant_email, m.seat_status, r.current_step FROM meetup_run_members m JOIN meetup_runs r ON r.id = m.run_id WHERE m.run_id = $1 AND m.id = $2 FOR UPDATE OF m, r`, [req.params.id, req.params.memberId]);
    if (!member.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Participant seat not found.' }); }
    if (!['accepted', 'confirmed'].includes(member.rows[0].seat_status)) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Only an accepted participant can have a payment recorded.' }); }
    const payment = await client.query(`
      INSERT INTO meetup_run_payments (run_id, member_id, status, paid_at, recorded_by, notes)
      VALUES ($1, $2, $3, CASE WHEN $3 = 'paid' THEN NOW() ELSE NULL END, $4, $5)
      ON CONFLICT (run_id, member_id) DO UPDATE SET
        status = EXCLUDED.status,
        paid_at = CASE WHEN EXCLUDED.status = 'paid' THEN COALESCE(meetup_run_payments.paid_at, NOW()) ELSE NULL END,
        recorded_by = EXCLUDED.recorded_by,
        notes = EXCLUDED.notes,
        updated_at = NOW()
      RETURNING *
    `, [req.params.id, req.params.memberId, status, req.session?.email || 'admin', typeof notes === 'string' ? notes.slice(0, 1000) : null]);
    if (status === 'paid') await client.query("UPDATE meetup_run_members SET seat_status = 'confirmed', updated_at = NOW() WHERE id = $1", [req.params.memberId]);
    else await client.query("UPDATE meetup_run_members SET seat_status = 'accepted', updated_at = NOW() WHERE id = $1", [req.params.memberId]);
    await client.query(`INSERT INTO meetup_run_activity (run_id, participant_email, action_type, actor, details) VALUES ($1, $2, 'manual_payment_recorded', $3, $4::jsonb)`, [req.params.id, member.rows[0].participant_email, req.session?.email || 'admin', JSON.stringify({ status, notes: typeof notes === 'string' ? notes.slice(0, 1000) : '' })]);
    if (status === 'paid' && member.rows[0].current_step === 'payment_pending') {
      const allPaid = await client.query(`
        SELECT COUNT(*)::int AS seats,
          COUNT(*) FILTER (WHERE p.status = 'paid')::int AS paid
        FROM meetup_run_members m LEFT JOIN meetup_run_payments p ON p.run_id = m.run_id AND p.member_id = m.id
        WHERE m.run_id = $1 AND m.seat_status IN ('accepted','confirmed')
      `, [req.params.id]);
      if (allPaid.rows[0].seats === 8 && allPaid.rows[0].paid === 8) {
        await client.query("UPDATE meetup_runs SET current_step = 'venue_pending', updated_at = NOW() WHERE id = $1", [req.params.id]);
        await client.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, details) VALUES ($1, 'all_payments_recorded', 'admin', '{"next":"venue_pending"}'::jsonb)`, [req.params.id]);
      }
    }
    await client.query('COMMIT');
    res.json({ success: true, payment: payment.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error recording manual meetup payment:', error);
    res.status(500).json({ error: 'Could not save payment status.' });
  } finally { client.release(); }
});

app.post('/api/meetup-runs/:id/venue', requireAuth, async (req, res) => {
  const { venueType, district, venueName, address, details } = req.body || {};
  const allowedTypes = ['bar', 'cafe', 'bouldering', 'park'];
  if (!allowedTypes.includes(venueType) || typeof district !== 'string' || !district.trim() || typeof venueName !== 'string' || !venueName.trim() || typeof address !== 'string' || !address.trim()) {
    return res.status(400).json({ error: 'Choose a venue type and provide a district, venue name, and full address.' });
  }
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const runResult = await client.query(`
      SELECT r.*, COALESCE(s.slot_at, r.event_at) AS meetup_at
      FROM meetup_runs r LEFT JOIN meetup_run_time_slots s ON s.id = r.selected_slot_id
      WHERE r.id = $1 FOR UPDATE OF r
    `, [req.params.id]);
    if (!runResult.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Run not found.' }); }
    const run = runResult.rows[0];
    if (!['active', 'paused'].includes(run.status) || (run.current_step !== 'venue_pending' && !(run.status === 'paused' && run.resume_status === 'venue_pending'))) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Venue booking can be recorded only after the run reaches venue_pending.' });
    }
    const members = await client.query(`
      SELECT m.id, m.venue_preference, p.status AS payment_status
      FROM meetup_run_members m LEFT JOIN meetup_run_payments p ON p.run_id = m.run_id AND p.member_id = m.id
      WHERE m.run_id = $1 AND m.seat_status IN ('accepted','confirmed')
      ORDER BY m.candidate_rank NULLS LAST, m.id FOR UPDATE OF m
    `, [run.id]);
    if (members.rowCount !== 8 || members.rows.some(member => member.payment_status !== 'paid')) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'All eight current participants must be recorded as paid before confirming the venue.' });
    }
    if (venueType === 'park') {
      if (!run.meetup_at) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'A selected event date is required before choosing a park.' }); }
      const month = Number(new Intl.DateTimeFormat('en', { timeZone: 'Europe/Berlin', month: 'numeric' }).format(new Date(run.meetup_at)));
      if (month < 5 || month > 9) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Park venues are available only from May through September.' }); }
    }
    const tally = { bar: 0, cafe: 0, bouldering: 0, park: 0, notProvided: 0 };
    for (const member of members.rows) {
      const category = venueCategory(member.venue_preference);
      if (category) tally[category]++;
      else tally.notProvided++;
    }
    await client.query(`
      UPDATE meetup_runs SET venue_preference_tally = $2::jsonb, venue_type = $3,
        venue_district = $4, venue_name = $5, venue_address = $6, venue_details = $7,
        venue_confirmed_at = NOW(), current_step = 'venue_confirmed', updated_at = NOW()
      WHERE id = $1
    `, [run.id, JSON.stringify(tally), venueType, district.trim().slice(0, 120), venueName.trim().slice(0, 255), address.trim().slice(0, 2000), typeof details === 'string' ? details.trim().slice(0, 2000) : null]);
    await client.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, details) VALUES ($1, 'venue_manually_confirmed', 'admin', $2::jsonb)`, [run.id, JSON.stringify({ venueType, district: district.trim(), venueName: venueName.trim(), preferenceTally: tally })]);
    await client.query('COMMIT');
    res.json({ success: true, currentStep: 'venue_confirmed', venuePreferenceTally: tally });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error recording meetup venue:', error);
    res.status(500).json({ error: 'Could not save venue confirmation.' });
  } finally { client.release(); }
});

app.post('/api/meetup-runs/:id/response-links', requireAuth, async (req, res) => {
  const emailType = req.body?.emailType;
  const memberId = req.body?.memberId;
  const fixedSlotId = req.body?.fixedSlotId;
  if (!['email1', 'email2', 'email3'].includes(emailType)) return res.status(400).json({ error: 'Choose Email 1, 2, or 3.' });
  if (emailType !== 'email1' && !Number.isInteger(Number(memberId))) return res.status(400).json({ error: 'Choose a specific run member for Email 2 or Email 3.' });
  if (emailType === 'email3' && !Number.isInteger(Number(fixedSlotId))) return res.status(400).json({ error: 'Email 3 needs its confirmed date/time option.' });
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const runResult = await client.query('SELECT * FROM meetup_runs WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!runResult.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Run not found.' }); }
    const run = runResult.rows[0];
    if (run.status !== 'active') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Start the run before creating response links.' }); }
    const slots = await client.query('SELECT id, slot_at FROM meetup_run_time_slots WHERE run_id = $1 ORDER BY slot_at', [run.id]);
    if (!slots.rows.length) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Add date/time options before creating response links.' }); }
    const now = new Date();
    const deadlineHours = emailType === 'email1' ? 48 : 24;
    if (emailType === 'email1' && slots.rows.some(slot => new Date(slot.slot_at).getTime() < now.getTime() + 21 * 24 * 60 * 60 * 1000)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Every Email 1 date/time option must be at least three weeks in the future.' });
    }
    if (emailType === 'email3' && !slots.rows.some(slot => Number(slot.id) === Number(fixedSlotId))) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'The selected fixed date/time does not belong to this run.' }); }
    if (emailType === 'email2' && (run.current_step !== 'awaiting_initial_responses' || !run.initial_voting_deadline || new Date(run.initial_voting_deadline) <= now)) {
      await client.query('ROLLBACK'); return res.status(409).json({ error: 'Email 2 replacements can only be invited during the original voting window.' });
    }
    if (emailType === 'email3' && (run.current_step !== 'filling_group' || Number(run.selected_slot_id) !== Number(fixedSlotId))) {
      await client.query('ROLLBACK'); return res.status(409).json({ error: 'Email 3 must use the selected date/time while the run is filling its group.' });
    }
    let members;
    if (emailType === 'email1') {
      members = await client.query(`SELECT id, participant_email FROM meetup_run_members WHERE run_id = $1 AND seat_role = 'initial' AND seat_status = 'candidate' ORDER BY candidate_rank LIMIT 8`, [run.id]);
      if (members.rows.length !== 8) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Email 1 needs exactly eight initial candidates in the queue.' }); }
      const prior = await client.query("SELECT COUNT(*) FILTER (WHERE sent_at IS NOT NULL)::int AS sent_count FROM meetup_run_invitations WHERE run_id = $1 AND email_type = 'email1'", [run.id]);
      if (prior.rows[0].sent_count) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Email 1 has already been marked sent for this run.' }); }
      await client.query("UPDATE meetup_run_invitations SET revoked_at = NOW() WHERE run_id = $1 AND email_type = 'email1' AND sent_at IS NULL AND revoked_at IS NULL", [run.id]);
    } else {
      members = await client.query('SELECT id, participant_email, seat_role FROM meetup_run_members WHERE run_id = $1 AND id = $2', [run.id, memberId]);
      if (!members.rows.length || members.rows[0].seat_role !== 'replacement') { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Email 2 and Email 3 links are for a replacement candidate.' }); }
      if (members.rows[0].seat_status !== 'candidate') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This replacement is no longer available for an invitation.' }); }
      const active = await client.query("SELECT 1 FROM meetup_run_invitations WHERE run_id = $1 AND email_type = $2 AND response_status = 'pending' AND revoked_at IS NULL AND (sent_at IS NULL OR deadline_at > NOW()) LIMIT 1", [run.id, emailType]);
      if (active.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Another replacement invitation of this type is still active.' }); }
    }
    const links = [];
    for (const member of members.rows) {
      const roundResult = await client.query('SELECT COALESCE(MAX(round), 0)::int AS round FROM meetup_run_invitations WHERE member_id = $1 AND email_type = $2', [member.id, emailType]);
      const round = roundResult.rows[0].round + 1;
      const token = crypto.randomBytes(32).toString('base64url');
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      const invitationId = uuidv4();
      await client.query(`
        INSERT INTO meetup_run_invitations (id, run_id, member_id, email_type, round, token_hash, token_ciphertext, fixed_slot_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `, [invitationId, run.id, member.id, emailType, round, tokenHash, encryptEmailPayload({ token }, sessionSecret), emailType === 'email3' ? fixedSlotId : null]);
      if (emailType !== 'email1') await client.query("UPDATE meetup_run_members SET seat_status = 'invited', updated_at = NOW() WHERE id = $1", [member.id]);
      const baseUrl = `/meetup-response?token=${encodeURIComponent(token)}`;
      links.push({
        invitationId, memberId: member.id, email: member.participant_email, url: baseUrl,
        declineUrl: `${baseUrl}&action=decline`,
        acceptUrl: emailType === 'email3' ? `${baseUrl}&action=accept` : null
      });
    }
    if (emailType === 'email1') {
      await client.query("UPDATE meetup_runs SET current_step = 'email1_links_prepared', updated_at = NOW() WHERE id = $1", [run.id]);
    }
    await client.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, details) VALUES ($1, 'response_links_created', 'admin', $2::jsonb)`, [run.id, JSON.stringify({ emailType, count: links.length, deadlineHours, activeAfterManualSend: true })]);
    await client.query('COMMIT');
    res.status(201).json({ emailType, links, deadlineHours, message: 'Response links created. No emails were sent; the response deadline starts when you record the email as sent.' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error creating meetup response links:', error);
    res.status(500).json({ error: 'Failed to create response links.' });
  } finally { client.release(); }
});

app.post('/api/meetup-runs/:id/mark-invitations-sent', requireAuth, async (req, res) => {
  const invitationIds = req.body?.invitationIds;
  if (!Array.isArray(invitationIds) || !invitationIds.length || invitationIds.length > 8 || invitationIds.some(id => typeof id !== 'string')) {
    return res.status(400).json({ error: 'Choose one to eight invitation records to mark as sent.' });
  }
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const run = await client.query('SELECT status FROM meetup_runs WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!run.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Run not found.' }); }
    if (run.rows[0].status !== 'active') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Only active runs can record invitation sends.' }); }
    const invitations = await client.query(`
      SELECT i.id, i.email_type, i.member_id, i.sent_at, i.revoked_at
      FROM meetup_run_invitations i WHERE i.run_id = $1 AND i.id = ANY($2::uuid[]) FOR UPDATE
    `, [req.params.id, invitationIds]);
    if (invitations.rowCount !== new Set(invitationIds).size || invitations.rows.some(row => row.revoked_at)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'One or more selected invitation links are invalid or revoked.' });
    }
    if (invitations.rows.some(row => row.email_type === 'email1') && (invitations.rows.length !== 8 || invitations.rows.some(row => row.email_type !== 'email1'))) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Record all eight Email 1 messages together after sending them.' });
    }
    const sentAt = new Date();
    for (const invitation of invitations.rows) {
      await client.query(`
        UPDATE meetup_run_invitations
        SET sent_at = COALESCE(sent_at, $2),
            deadline_at = COALESCE(deadline_at, $2 + CASE WHEN email_type = 'email1' THEN INTERVAL '48 hours' ELSE INTERVAL '24 hours' END),
            expires_at = COALESCE(expires_at, $2 + CASE WHEN email_type = 'email1' THEN INTERVAL '48 hours' ELSE INTERVAL '24 hours' END + INTERVAL '30 days')
        WHERE id = $1
      `, [invitation.id, sentAt]);
      await client.query(`UPDATE meetup_run_members SET response_deadline = (SELECT deadline_at FROM meetup_run_invitations WHERE id = $2), updated_at = NOW() WHERE id = $1`, [invitation.member_id, invitation.id]);
    }
    const email1 = invitations.rows.filter(row => row.email_type === 'email1');
    if (email1.length) {
      await client.query(`
        UPDATE meetup_runs SET initial_voting_deadline = COALESCE(initial_voting_deadline, $2 + INTERVAL '48 hours'),
          current_step = 'awaiting_initial_responses', updated_at = NOW() WHERE id = $1
      `, [req.params.id, sentAt]);
    }
    await client.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, details) VALUES ($1, 'invitations_marked_sent', 'admin', $2::jsonb)`, [req.params.id, JSON.stringify({ invitationIds, count: invitations.rows.length, recordedAt: sentAt.toISOString() })]);
    const deadlines = await client.query('SELECT id, email_type, deadline_at FROM meetup_run_invitations WHERE id = ANY($1::uuid[]) ORDER BY id', [invitationIds]);
    await client.query('COMMIT');
    res.json({ success: true, deadlines: deadlines.rows, message: 'Manual send recorded. Response deadlines have started.' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error marking meetup invitations sent:', error);
    res.status(500).json({ error: 'Could not record the manual email send.' });
  } finally { client.release(); }
});

app.post('/api/meetup-runs/:id/match', requireAuth, async (req, res) => {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const runResult = await client.query('SELECT * FROM meetup_runs WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!runResult.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Run not found.' }); }
    const run = runResult.rows[0];
    if (run.status !== 'draft') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Matching can only be prepared for a draft run.' }); }
    const existingMembers = await client.query('SELECT COUNT(*)::int AS count FROM meetup_run_members WHERE run_id = $1', [run.id]);
    if (existingMembers.rows[0].count) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This run already has a candidate queue. Clear or edit it before rebuilding.' }); }

    const people = await client.query(`
      SELECT p.id, p.data FROM imported_data p
      WHERE NOT EXISTS (
        SELECT 1 FROM participant_invitation_preferences pref
        WHERE LOWER(pref.participant_email) = LOWER(COALESCE(p.data->>'Email', p.data->>'email'))
      )
      ORDER BY p.id
    `);
    const historicalGroups = await client.query(`
      SELECT event_id::text AS group_id, LOWER(email) AS email
      FROM event_participation ep JOIN events e ON e.id = ep.event_id
      WHERE (e.event_category = 'external_group' AND (ep.invited = TRUE OR ep.attended = TRUE))
         OR (e.event_category = 'dda_group' AND ep.attended = TRUE)
      UNION ALL
      SELECT m.run_id::text AS group_id, LOWER(m.participant_email) AS email
      FROM meetup_run_members m
      WHERE m.attended = TRUE
    `);
    const groupEmails = new Map();
    for (const row of historicalGroups.rows) {
      if (!groupEmails.has(row.group_id)) groupEmails.set(row.group_id, new Set());
      groupEmails.get(row.group_id).add(row.email);
    }
    const conflictPairs = new Set();
    for (const emails of groupEmails.values()) {
      const members = [...emails];
      for (let left = 0; left < members.length; left++) {
        for (let right = left + 1; right < members.length; right++) {
          conflictPairs.add([members[left], members[right]].sort().join('|'));
        }
      }
    }
    const profiles = people.rows.map(row => matchingProfile(row.data, row.id, run));
    const eligible = profiles.filter(profile => profile.baseEligible && profile.email);
    const { group, searchLimitReached } = findInitialMatchingGroup(eligible, run.group_type, conflictPairs);
    if (searchLimitReached) {
      await client.query('ROLLBACK');
      return res.status(422).json({ error: 'The compatible-group search reached its safety limit. Narrow the run filters or reduce the candidate pool, then try again.', eligibleCount: eligible.length });
    }
    if (!group) {
      const straightMen = eligible.filter(profile => profile.gender === 'man').length;
      const straightWomen = eligible.filter(profile => profile.gender === 'woman').length;
      await client.query('ROLLBACK');
      return res.status(422).json({
        error: run.group_type === 'straight'
          ? `No compatible 4 men + 4 women group of eight was found after applying age and prior-event separation rules. Matching pool: ${straightMen} men, ${straightWomen} women.`
          : 'No compatible queer group of eight was found after applying age and prior-event separation rules.',
        eligibleCount: eligible.length,
        men: straightMen,
        women: straightWomen
      });
    }
    const initialIds = new Set(group.map(person => person.id));
    const replacements = [];
    const protectedGroup = [...group];
    for (const person of eligible) {
      if (initialIds.has(person.id)) continue;
      if (!protectedGroup.every(member => agesMutuallyCompatible(member, person) &&
        !conflictPairs.has([member.email, person.email].sort().join('|')))) continue;
      replacements.push(person);
      protectedGroup.push(person);
    }
    const queue = [
      ...group.map((person, index) => ({ ...person, role: 'initial', rank: index + 1 })),
      ...replacements.map((person, index) => ({ ...person, role: 'replacement', rank: group.length + index + 1 }))
    ];
    await client.query(`
      INSERT INTO meetup_run_members (run_id, imported_data_id, participant_email, seat_role, candidate_rank, seat_status, venue_preference)
      SELECT $1, entries.person_id, entries.email, entries.role, entries.rank, 'candidate', entries.venue_preference
      FROM UNNEST($2::int[], $3::text[], $4::text[], $5::int[], $6::text[]) AS entries(person_id, email, role, rank, venue_preference)
    `, [run.id, queue.map(person => person.id), queue.map(person => person.email), queue.map(person => person.role), queue.map(person => person.rank), queue.map(person => normalizedField(person.data, ['Venue Preferences', 'Venue Preference']))]);
    await client.query("UPDATE meetup_runs SET current_step = 'candidate_review', updated_at = NOW() WHERE id = $1", [run.id]);
    await client.query(`
      INSERT INTO meetup_run_activity (run_id, action_type, actor, details)
      VALUES ($1, 'candidate_queue_built', 'admin', $2::jsonb)
    `, [run.id, JSON.stringify({ initialCount: group.length, replacementCount: replacements.length, eligibleCount: eligible.length, priorEventConflictPairs: conflictPairs.size, algorithm: 'strict-v2-prior-event-separation' })]);
    await client.query('COMMIT');
    res.status(201).json({ success: true, initialCount: group.length, replacementCount: replacements.length, eligibleCount: eligible.length, members: queue.map(person => ({ email: person.email, role: person.role, rank: person.rank, gender: person.gender })) });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error building meetup candidate queue:', error);
    res.status(500).json({ error: 'Failed to build candidate queue.' });
  } finally { client.release(); }
});

app.get('/api/meetup-response', async (req, res) => {
  const token = String(req.query.token || '');
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return res.status(400).json({ error: 'This personal response link is invalid.' });
  try {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const pool = getPool();
    const result = await pool.query(`
      SELECT i.id, i.run_id, i.member_id, i.email_type, i.sent_at, i.deadline_at, i.expires_at, i.fixed_slot_id, i.response_status, i.responded_at,
        r.name AS run_name, r.group_type, r.relationship_style, r.intention_set, r.initial_voting_deadline, r.status AS run_status,
        m.participant_email, m.seat_status, p.data
      FROM meetup_run_invitations i
      JOIN meetup_runs r ON r.id = i.run_id
      JOIN meetup_run_members m ON m.id = i.member_id
      JOIN imported_data p ON p.id = m.imported_data_id
      WHERE i.token_hash = $1 AND i.revoked_at IS NULL
    `, [tokenHash]);
    if (!result.rows.length) return res.status(404).json({ error: 'This personal response link is invalid or has been replaced.' });
    const invitation = result.rows[0];
    if (!invitation.sent_at || !invitation.deadline_at) return res.status(409).json({ error: 'This invitation has not been marked as sent yet. Please try again later.' });
    if (new Date(invitation.expires_at).getTime() <= Date.now()) return res.status(410).json({ error: 'This response link has expired. Contact the event team if you still need to update your response.' });
    const [slots, votes, consent] = await Promise.all([
      invitation.email_type === 'email3'
        ? pool.query('SELECT id, slot_at FROM meetup_run_time_slots WHERE id = $1 AND run_id = $2', [invitation.fixed_slot_id, invitation.run_id])
        : pool.query('SELECT id, slot_at FROM meetup_run_time_slots WHERE run_id = $1 ORDER BY slot_at', [invitation.run_id]),
      pool.query('SELECT v.slot_id FROM meetup_run_votes v WHERE v.invitation_id = $1 ORDER BY v.slot_id', [invitation.id]),
      pool.query('SELECT 1 FROM participant_workflow_consent WHERE LOWER(participant_email) = LOWER($1)', [invitation.participant_email])
    ]);
    const data = invitation.data || {};
    const name = normalizedField(data, ['Name', 'First Name', 'Full Name']);
    await pool.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, participant_email, details) VALUES ($1, 'response_link_opened', 'participant', $2, $3::jsonb)`, [invitation.run_id, invitation.participant_email, JSON.stringify({ invitationId: invitation.id, emailType: invitation.email_type })]);
    res.json({
      invitation: { emailType: invitation.email_type, sentAt: invitation.sent_at, deadlineAt: invitation.deadline_at, expiresAt: invitation.expires_at, responseStatus: invitation.response_status, respondedAt: invitation.responded_at },
      run: { name: invitation.run_name, groupType: invitation.group_type, relationshipStyle: invitation.relationship_style, intentions: invitation.intention_set || [] },
      participant: { name, email: invitation.participant_email },
      slots: slots.rows,
      selectedSlotIds: votes.rows.map(row => Number(row.slot_id)),
      consentRequired: invitation.email_type === 'email1' && !consent.rows.length,
      isLate: new Date(invitation.deadline_at).getTime() < Date.now()
    });
  } catch (error) {
    console.error('Error loading meetup response link:', error);
    res.status(500).json({ error: 'Could not load this response form.' });
  }
});

app.get('/api/meetup/venue-access', async (req, res) => {
  const token = String(req.query.token || '');
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return res.status(400).json({ error: 'The personal quiz link is invalid.' });
  res.set('Cache-Control', 'no-store');
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const access = await client.query(`
      SELECT a.id AS access_id, a.passed_at, m.id AS member_id, m.participant_email, m.seat_status,
        r.id AS run_id, r.current_step, r.venue_type, r.venue_district, r.venue_name, r.venue_address, r.venue_details,
        COALESCE(s.slot_at, r.event_at) AS meetup_at
      FROM meetup_run_quiz_access a JOIN meetup_runs r ON r.id = a.run_id
      JOIN meetup_run_members m ON m.id = a.member_id
      LEFT JOIN meetup_run_time_slots s ON s.id = r.selected_slot_id
      WHERE a.token_hash = $1 FOR UPDATE OF a
    `, [tokenHash]);
    if (!access.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'The personal quiz link is invalid.' }); }
    const member = access.rows[0];
    if (member.seat_status !== 'confirmed' || !['venue_confirmed', 'event_ready', 'event_complete', 'follow_up', 'complete'].includes(member.current_step) || !member.venue_address) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Venue details are not ready for this participant yet.' });
    }
    const quiz = await client.query(`
      SELECT COUNT(q.id)::int AS total,
        COUNT(s.question_id) FILTER (WHERE s.is_correct)::int AS correct,
        COUNT(DISTINCT s.question_id)::int AS submitted
      FROM quizzes z LEFT JOIN quiz_questions q ON q.quiz_id = z.id
      LEFT JOIN quiz_submissions s ON s.quiz_id = z.id AND s.question_id = q.id AND s.voter_token = $2
      WHERE z.id = $1
    `, [QUIZ_ID, token]);
    const totals = quiz.rows[0];
    const passed = totals.total > 0 && totals.submitted === totals.total && totals.correct === totals.total;
    if (!passed) { await client.query('COMMIT'); return res.json({ passed: false, totalQuestions: totals.total, submittedAnswers: totals.submitted }); }
    if (!member.passed_at) {
      await client.query('UPDATE meetup_run_quiz_access SET passed_at = NOW() WHERE id = $1', [member.access_id]);
      await client.query(`INSERT INTO meetup_run_activity (run_id, participant_email, action_type, actor, details) VALUES ($1, $2, 'conduct_quiz_passed', 'participant', $3::jsonb)`, [member.run_id, member.participant_email, JSON.stringify({ requiredScore: 100, correctAnswers: totals.correct, totalQuestions: totals.total })]);
    }
    await client.query('COMMIT');
    res.json({ passed: true, location: `${member.venue_name}, ${member.venue_district}`, address: member.venue_address, details: member.venue_details || '', time: member.meetup_at ? new Date(member.meetup_at).toLocaleString('en-GB', { timeZone: 'Europe/Berlin' }) : '' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error checking meetup quiz gate:', error);
    res.status(500).json({ error: 'Could not verify the quiz pass.' });
  } finally { client.release(); }
});

app.get('/api/meetup/feedback-request', async (req, res) => {
  const token = String(req.query.token || '');
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return res.status(400).json({ error: 'This personal feedback link is invalid.' });
  try {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const result = await getPool().query(`
      SELECT f.requested_options, f.submitted_at, r.name AS run_name
      FROM meetup_run_feedback_requests f JOIN meetup_runs r ON r.id = f.run_id
      JOIN meetup_run_members m ON m.id = f.member_id
      WHERE f.token_hash = $1 AND m.seat_status = 'confirmed'
    `, [tokenHash]);
    if (!result.rowCount) return res.status(404).json({ error: 'This personal feedback link is invalid.' });
    res.set('Cache-Control', 'no-store');
    res.json({ runName: result.rows[0].run_name, options: result.rows[0].requested_options || [], submittedAt: result.rows[0].submitted_at });
  } catch (error) {
    console.error('Error loading meetup feedback request:', error);
    res.status(500).json({ error: 'Could not load your feedback choices.' });
  }
});

app.post('/api/meetup/feedback-request', async (req, res) => {
  const { token, options } = req.body || {};
  const allowed = new Set(['dda_statistic', 'individual_two_people']);
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{40,60}$/.test(token) || !Array.isArray(options) || options.some(option => !allowed.has(option))) {
    return res.status(400).json({ error: 'Choose valid feedback options.' });
  }
  const selected = [...new Set(options)];
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const request = await client.query(`
      SELECT f.id, f.run_id, f.member_id, m.participant_email, m.seat_status
      FROM meetup_run_feedback_requests f JOIN meetup_run_members m ON m.id = f.member_id
      WHERE f.token_hash = $1 FOR UPDATE OF f
    `, [tokenHash]);
    if (!request.rowCount || request.rows[0].seat_status !== 'confirmed') { await client.query('ROLLBACK'); return res.status(404).json({ error: 'This personal feedback link is invalid.' }); }
    const item = request.rows[0];
    await client.query('UPDATE meetup_run_feedback_requests SET requested_options = $2::text[], submitted_at = NOW(), updated_at = NOW() WHERE id = $1', [item.id, selected]);
    await client.query(`INSERT INTO meetup_run_activity (run_id, participant_email, action_type, actor, details) VALUES ($1,$2,'feedback_request_saved','participant',$3::jsonb)`, [item.run_id, item.participant_email, JSON.stringify({ options: selected })]);
    await client.query('COMMIT');
    res.json({ success: true, options: selected });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error saving meetup feedback request:', error);
    res.status(500).json({ error: 'Could not save your feedback choices.' });
  } finally { client.release(); }
});

app.post('/api/meetup-response', async (req, res) => {
  const { token, action, slotIds = [], consentAccepted = false } = req.body || {};
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{40,60}$/.test(token)) return res.status(400).json({ error: 'This personal response link is invalid.' });
  if (!['availability', 'cannot_attend', 'accept', 'decline'].includes(action) || !Array.isArray(slotIds)) return res.status(400).json({ error: 'The response is invalid.' });
  const pool = getPool();
  const client = await pool.connect();
  try {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await client.query('BEGIN');
    const result = await client.query(`
      SELECT i.*, r.initial_voting_deadline, m.participant_email, m.id AS member_id
      FROM meetup_run_invitations i JOIN meetup_runs r ON r.id = i.run_id JOIN meetup_run_members m ON m.id = i.member_id
      WHERE i.token_hash = $1 AND i.revoked_at IS NULL FOR UPDATE OF i, m
    `, [tokenHash]);
    if (!result.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'This personal response link is invalid or has been replaced.' }); }
    const invitation = result.rows[0];
    if (!invitation.sent_at || !invitation.deadline_at) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This invitation has not been marked as sent yet.' }); }
    if (new Date(invitation.expires_at).getTime() <= Date.now()) { await client.query('ROLLBACK'); return res.status(410).json({ error: 'This response link has expired.' }); }
    const emailType = invitation.email_type;
    const availabilityType = emailType === 'email1' || emailType === 'email2';
    if ((availabilityType && !['availability', 'cannot_attend'].includes(action)) || (!availabilityType && !['accept', 'decline'].includes(action))) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'This response does not match the type of invitation.' });
    }
    const chosenIds = [...new Set(slotIds.map(Number))];
    if (chosenIds.some(id => !Number.isInteger(id) || id <= 0) || (action === 'availability' && !chosenIds.length) || (action !== 'availability' && chosenIds.length)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: action === 'availability' ? 'Choose at least one date/time option.' : 'The response contained unexpected date/time choices.' });
    }
    if (emailType === 'email3' && action === 'accept' && (chosenIds.length || !invitation.fixed_slot_id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'The fixed date/time invitation is incomplete.' });
    }
    if (availabilityType && chosenIds.length) {
      const valid = await client.query('SELECT id FROM meetup_run_time_slots WHERE run_id = $1 AND id = ANY($2::bigint[])', [invitation.run_id, chosenIds]);
      if (valid.rowCount !== chosenIds.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'One or more selected date/time options are not part of this invitation.' }); }
    }
    const isLate = new Date(invitation.deadline_at).getTime() < Date.now();
    const responseType = action;
    const historyChoices = emailType === 'email3' && action === 'accept' ? [Number(invitation.fixed_slot_id)] : chosenIds;
    let hasConsent = false;
    if (emailType === 'email1' && action === 'availability') {
      const existing = await client.query('SELECT 1 FROM participant_workflow_consent WHERE LOWER(participant_email) = LOWER($1)', [invitation.participant_email]);
      hasConsent = Boolean(existing.rows.length);
      if (!hasConsent && consentAccepted !== true) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Please agree to participant data use and essential event emails before submitting your date choices.' }); }
      if (!hasConsent) {
        const consentText = 'I agree to use of my participant data for group matching and event coordination, and to receive essential event emails about this invitation and meetup.';
        await client.query(`INSERT INTO participant_workflow_consent (participant_email, consent_version, consent_text, source_run_id) VALUES ($1, 'meetup-run-v1', $2, $3) ON CONFLICT (participant_email) DO NOTHING`, [invitation.participant_email.toLowerCase(), consentText, invitation.run_id]);
        hasConsent = true;
      }
    }
    const withinOriginalWindow = invitation.initial_voting_deadline && Date.now() <= new Date(invitation.initial_voting_deadline).getTime();
    const voteCounted = availabilityType && action === 'availability' && !isLate && Boolean(withinOriginalWindow);
    if (!isLate && availabilityType) {
      await client.query('DELETE FROM meetup_run_votes WHERE invitation_id = $1', [invitation.id]);
      if (voteCounted) {
        for (const slotId of chosenIds) await client.query('INSERT INTO meetup_run_votes (invitation_id, slot_id) VALUES ($1, $2)', [invitation.id, slotId]);
      }
    }
    const finalStatus = action === 'cannot_attend' || action === 'decline'
      ? 'declined'
      : (isLate && invitation.response_status !== 'responded' ? 'late' : 'responded');
    await client.query(`UPDATE meetup_run_invitations SET response_status = $2, responded_at = NOW() WHERE id = $1`, [invitation.id, finalStatus]);
    if (action === 'cannot_attend' || action === 'decline') {
      await client.query("UPDATE meetup_run_members SET seat_status = 'declined', updated_at = NOW() WHERE id = $1", [invitation.member_id]);
    } else if (emailType === 'email3' && !isLate && action === 'accept') {
      await client.query("UPDATE meetup_run_members SET seat_status = 'accepted', updated_at = NOW() WHERE id = $1", [invitation.member_id]);
    }
    await client.query(`
      INSERT INTO meetup_run_response_history (invitation_id, response_type, choices, consent_accepted, is_late, vote_counted)
      VALUES ($1, $2, $3::jsonb, $4, $5, $6)
    `, [invitation.id, responseType, JSON.stringify(historyChoices), hasConsent && emailType === 'email1', isLate, voteCounted]);
    await client.query(`
      INSERT INTO meetup_run_activity (run_id, action_type, actor, participant_email, details)
      VALUES ($1, 'participant_response_recorded', 'participant', $2, $3::jsonb)
    `, [invitation.run_id, invitation.participant_email, JSON.stringify({ invitationId: invitation.id, emailType, responseType, slotIds: historyChoices, consentAccepted: hasConsent && emailType === 'email1', isLate, voteCounted })]);
    await client.query('COMMIT');
    res.json({ success: true, isLate, voteCounted, status: finalStatus, message: isLate ? 'Your response was recorded as late and won’t change the vote tally.' : (action === 'cannot_attend' || action === 'decline' ? 'Thanks for letting us know. We’ll invite you next time.' : 'Your response has been saved.'), consentRecorded: hasConsent && emailType === 'email1' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error saving meetup response:', error);
    res.status(500).json({ error: 'Could not save your response.' });
  } finally { client.release(); }
});

app.post('/api/meetup-response/unsubscribe', async (req, res) => {
  const token = String(req.body?.token || '');
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return res.status(400).json({ error: 'This personal response link is invalid.' });
  try {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const pool = getPool();
    const result = await pool.query('SELECT i.id, i.run_id, m.participant_email FROM meetup_run_invitations i JOIN meetup_run_members m ON m.id = i.member_id WHERE i.token_hash = $1 AND i.revoked_at IS NULL AND i.sent_at IS NOT NULL', [tokenHash]);
    if (!result.rows.length) return res.status(404).json({ error: 'This personal response link is invalid.' });
    const invitation = result.rows[0];
    const preference = await pool.query(`INSERT INTO participant_invitation_preferences (participant_email) VALUES ($1) ON CONFLICT (participant_email) DO NOTHING RETURNING participant_email`, [invitation.participant_email.toLowerCase()]);
    let notificationStatus = 'already_unsubscribed';
    if (preference.rowCount) {
      const webhookUrl = process.env.MAKE_EMAIL_WEBHOOK_URL;
      const webhookSecret = process.env.MAKE_EMAIL_WEBHOOK_SECRET;
      notificationStatus = webhookUrl && webhookSecret ? 'dispatch_failed' : 'make_not_configured';
      if (webhookUrl && webhookSecret) {
        const event = {
          eventId: uuidv4(), eventType: 'unsubscribe_notice', recipient: 'duckdatingapps@gmail.com',
          participantEmail: invitation.participant_email, runId: invitation.run_id, invitationId: invitation.id,
          unsubscribedAt: new Date().toISOString()
        };
        const body = JSON.stringify(event);
        const signature = crypto.createHmac('sha256', webhookSecret).update(body).digest('hex');
        try {
          const response = await fetch(webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${webhookSecret}`, 'x-duck-event-signature': signature }, body, signal: AbortSignal.timeout(15000) });
          if (response.ok) notificationStatus = 'accepted_by_make';
        } catch (error) { console.error('Error dispatching unsubscribe notice through Make:', error.message); }
      }
    }
    await pool.query(`INSERT INTO meetup_run_activity (run_id, action_type, actor, participant_email, details) VALUES ($1, 'future_invites_unsubscribed', 'participant', $2, $3::jsonb)`, [invitation.run_id, invitation.participant_email, JSON.stringify({ invitationId: invitation.id, notificationStatus })]);
    res.json({ success: true, message: 'You are unsubscribed from future meetup invitations. Your current response and history remain unchanged.' });
  } catch (error) {
    console.error('Error recording meetup unsubscribe:', error);
    res.status(500).json({ error: 'Could not save your unsubscribe request.' });
  }
});

app.post('/api/meetup-runs/:id/start', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const run = await client.query('SELECT status, current_step FROM meetup_runs WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!run.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Run not found.' }); }
      if (run.rows[0].status !== 'draft') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Only a draft run can be started.' }); }
      if (run.rows[0].current_step !== 'candidate_review') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Build and review a candidate queue before starting the run.' }); }
      const slots = await client.query('SELECT slot_at FROM meetup_run_time_slots WHERE run_id = $1 ORDER BY slot_at', [req.params.id]);
      if (!slots.rows.length) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Add at least one proposed date/time before starting the run.' }); }
      if (slots.rows.some(slot => new Date(slot.slot_at).getTime() < Date.now() + 21 * 24 * 60 * 60 * 1000)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Every proposed Email 1 date/time option must be at least three weeks in the future.' });
      }
      await client.query("UPDATE meetup_runs SET status = 'active', current_step = 'candidate_matching', updated_at = NOW() WHERE id = $1", [req.params.id]);
      await client.query("INSERT INTO meetup_run_activity (run_id, action_type, actor, details) VALUES ($1, 'run_started', 'admin', '{\"emails_sent\":false}'::jsonb)", [req.params.id]);
      await client.query('COMMIT');
      res.json({ success: true, status: 'active', currentStep: 'candidate_matching' });
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  } catch (error) {
    console.error('Error starting meetup run:', error);
    res.status(500).json({ error: 'Failed to start meetup run' });
  }
});

app.post('/api/meetup-runs/:id/pause', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const run = await client.query('SELECT status FROM meetup_runs WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!run.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Run not found.' }); }
      if (!['active', 'draft'].includes(run.rows[0].status)) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This run cannot be paused from its current status.' }); }
      await client.query("UPDATE meetup_runs SET resume_status = status, status = 'paused', paused_at = NOW(), updated_at = NOW() WHERE id = $1", [req.params.id]);
      await client.query("INSERT INTO meetup_run_activity (run_id, action_type, actor) VALUES ($1, 'run_paused', 'admin')", [req.params.id]);
      await client.query('COMMIT');
      res.json({ success: true, status: 'paused' });
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  } catch (error) {
    console.error('Error pausing meetup run:', error);
    res.status(500).json({ error: 'Failed to pause meetup run' });
  }
});

app.post('/api/meetup-runs/:id/resume', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const run = await client.query('SELECT status, resume_status FROM meetup_runs WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!run.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Run not found.' }); }
      if (run.rows[0].status !== 'paused') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Only a paused run can be resumed.' }); }
      const status = run.rows[0].resume_status === 'draft' ? 'draft' : 'active';
      await client.query('UPDATE meetup_runs SET status = $2, resume_status = NULL, paused_at = NULL, updated_at = NOW() WHERE id = $1', [req.params.id, status]);
      await client.query("INSERT INTO meetup_run_activity (run_id, action_type, actor, details) VALUES ($1, 'run_resumed', 'admin', $2::jsonb)", [req.params.id, JSON.stringify({ status })]);
      await client.query('COMMIT');
      res.json({ success: true, status });
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  } catch (error) {
    console.error('Error resuming meetup run:', error);
    res.status(500).json({ error: 'Failed to resume meetup run' });
  }
});

app.post('/api/meetup-runs/:id/manual-actions', requireAuth, async (req, res) => {
  const { step, outcome, participantEmail = '', notes = '' } = req.body || {};
  if (typeof step !== 'string' || !step.trim() || typeof outcome !== 'string' || !outcome.trim()) return res.status(400).json({ error: 'Step and outcome are required.' });
  if (String(notes).length > 4000) return res.status(400).json({ error: 'Notes must be 4,000 characters or fewer.' });
  try {
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const run = await client.query('SELECT status FROM meetup_runs WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!run.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Run not found.' }); }
      if (run.rows[0].status !== 'paused') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Pause the run before logging work done manually.' }); }
      const result = await client.query(`
        INSERT INTO meetup_run_activity (run_id, action_type, actor, participant_email, details)
        VALUES ($1, 'manual_action_recorded', 'admin', NULLIF($2, ''), $3::jsonb) RETURNING *
      `, [req.params.id, String(participantEmail).trim().toLowerCase(), JSON.stringify({ step: step.trim(), outcome: outcome.trim(), notes: String(notes).trim() })]);
      await client.query('COMMIT');
      res.status(201).json(result.rows[0]);
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  } catch (error) {
    console.error('Error recording manual meetup action:', error);
    res.status(500).json({ error: 'Failed to record manual action' });
  }
});

// Get all events
app.get('/api/events', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const result = await pool.query('SELECT * FROM events ORDER BY date DESC');
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching events:', error);
    res.status(500).json({ error: 'Failed to fetch events' });
  }
});

app.put('/api/events/:eventId/category', requireAuth, async (req, res) => {
  const category = req.body?.category;
  if (!['dda_group', 'external_group', 'other'].includes(category)) {
    return res.status(400).json({ error: 'Choose DDA 8-person, external group, or other.' });
  }
  try {
    const result = await getPool().query('UPDATE events SET event_category = $1, updated_at = NOW() WHERE id = $2 RETURNING id, event_category', [category, req.params.eventId]);
    if (!result.rows.length) return res.status(404).json({ error: 'Event not found.' });
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error classifying event:', error);
    res.status(500).json({ error: 'Could not update event category.' });
  }
});

// Record a planned event that was cancelled/failed and its RSVP yes/no responses.
app.post('/api/events/failed', requireAuth, async (req, res) => {
  const { name, date, eventType, eventCategory = 'other', attendingEmails, notAttendingEmails } = req.body || {};
  const parseEmails = value => String(value || '').split(/[\n,;]+/).map(email => email.trim().toLowerCase()).filter(Boolean);
  const attending = parseEmails(attendingEmails);
  const notAttending = parseEmails(notAttendingEmails);
  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 255 ||
      typeof eventType !== 'string' || !eventType.trim() || eventType.trim().length > 100 ||
      (date !== null && date !== undefined && date !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(date)) ||
      !['dda_group', 'external_group', 'other'].includes(eventCategory) ||
      attending.length + notAttending.length === 0 || attending.length + notAttending.length > 1000 ||
      [...attending, ...notAttending].some(email => !emailPattern.test(email))) {
    return res.status(400).json({ error: 'Enter an event name, event type, and at least one valid participant email.' });
  }
  if (new Set(attending).size !== attending.length || new Set(notAttending).size !== notAttending.length ||
      attending.some(email => notAttending.includes(email))) {
    return res.status(400).json({ error: 'Each participant must appear once and can only have one RSVP response.' });
  }

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const duplicateEvent = await client.query('SELECT id FROM events WHERE LOWER(name) = LOWER($1) LIMIT 1', [name.trim()]);
    if (duplicateEvent.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'An event with this name already exists.' });
    }

    const emails = [...attending, ...notAttending];
    const participants = await client.query(`
      SELECT DISTINCT ON (LOWER(COALESCE(data->>'Email', data->>'email')))
        COALESCE(data->>'Email', data->>'email') AS email
      FROM imported_data
      WHERE LOWER(COALESCE(data->>'Email', data->>'email')) = ANY($1::text[])
      ORDER BY LOWER(COALESCE(data->>'Email', data->>'email')), id
    `, [emails]);
    const participantByEmail = new Map(participants.rows.map(row => [row.email.toLowerCase(), row.email]));
    const unknownEmails = emails.filter(email => !participantByEmail.has(email));
    if (unknownEmails.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `These emails are not in participant data: ${unknownEmails.slice(0, 5).join(', ')}${unknownEmails.length > 5 ? ', …' : ''}` });
    }

    const created = await client.query(`
      INSERT INTO events (name, date, participation_fee, event_type, event_category, is_failed)
      VALUES ($1, $2, 0, $3, $4, TRUE) RETURNING id
    `, [name.trim(), date || null, eventType.trim(), eventCategory]);
    const eventId = created.rows[0].id;
    for (const [emailsForResponse, status] of [[attending, 'attending'], [notAttending, 'not_attending']]) {
      for (const inputEmail of emailsForResponse) {
        await client.query(`
          INSERT INTO event_participation
            (event_id, email, invited, responded, status, attended, paid, amount, free_entry)
          VALUES ($1, $2, TRUE, TRUE, $3, FALSE, FALSE, 0, FALSE)
        `, [eventId, participantByEmail.get(inputEmail)]);
      }
    }
    await client.query('COMMIT');
    res.status(201).json({ eventId, eventName: name.trim(), attendingCount: attending.length, notAttendingCount: notAttending.length });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error creating failed event:', error);
    res.status(500).json({ error: 'Failed to save failed event.' });
  } finally {
    client.release();
  }
});

async function refreshParticipantRollups(client, emails) {
  for (const email of [...new Set(emails.map(value => String(value).trim()).filter(Boolean))]) {
    const totals = await client.query(`
      SELECT COUNT(*) FILTER (WHERE attended)::INTEGER AS total_attended,
             COALESCE(SUM(amount) FILTER (WHERE paid), 0) AS total_paid
      FROM event_participation ep
      JOIN events e ON e.id = ep.event_id
      WHERE LOWER(ep.email) = LOWER($1) AND e.is_failed = FALSE
    `, [email]);
    await client.query(`
      INSERT INTO participant_metadata (email, total_attended, total_paid, reward_tag)
      VALUES ($1, $2, $3, CASE WHEN $2 >= 5 THEN 'FREE EVENT' WHEN $2 >= 3 THEN '50% OFF' ELSE NULL END)
      ON CONFLICT (email) DO UPDATE SET
        total_attended = EXCLUDED.total_attended,
        total_paid = EXCLUDED.total_paid,
        reward_tag = EXCLUDED.reward_tag,
        updated_at = NOW()
    `, [email, totals.rows[0].total_attended, totals.rows[0].total_paid]);
  }
}

// Preview or import one event admin PDF, Excel workbook, or CSV without deleting unrelated records.
app.post('/api/events/import', requireAuth, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose an event PDF, Excel, or CSV file.' });
  try {
    const eventCategory = req.body?.eventCategory || 'other';
    if (!['dda_group', 'external_group', 'other'].includes(eventCategory)) return res.status(400).json({ error: 'Choose DDA 8-person, external group, or other.' });
    const eventData = await parseEventUpload(req.file);
    const expectedRevenue = eventData.people.filter(person => person.paid && !person.freeEntry).reduce((sum, person) => sum + Number(person.amount || 0), 0);
    if (req.body.preview === 'true') {
      const existing = await getPool().query('SELECT id FROM events WHERE LOWER(name) = LOWER($1) LIMIT 1', [eventData.eventName]);
      return res.json({ eventName: eventData.eventName, date: eventData.date, fee: eventData.fee, participantCount: eventData.people.length, expectedRevenue, existing: existing.rows.length > 0 });
    }
    if (req.body.commit !== 'true') return res.status(400).json({ error: 'Review the file first, then confirm before saving.' });

    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      let eventResult = await client.query('SELECT id, is_failed FROM events WHERE LOWER(name) = LOWER($1) ORDER BY id LIMIT 1 FOR UPDATE', [eventData.eventName]);
      let eventId;
      const rollupEmails = new Set(eventData.people.map(person => person.email.trim()));
      if (eventResult.rows.length) {
        eventId = eventResult.rows[0].id;
        if (eventResult.rows[0].is_failed) throw new Error(`Event “${eventData.eventName}” is marked failed. Use the failed-event RSVP form to update it.`);
        await client.query('UPDATE events SET date = COALESCE($1, date), participation_fee = $2, event_category = $3, updated_at = NOW() WHERE id = $4', [eventData.date, eventData.fee, eventCategory, eventId]);
        const updatedPayments = await client.query('UPDATE event_participation SET amount = $1, updated_at = NOW() WHERE event_id = $2 AND paid = TRUE AND free_entry = FALSE RETURNING email', [eventData.fee, eventId]);
        updatedPayments.rows.forEach(row => rollupEmails.add(row.email));
      } else {
        const created = await client.query('INSERT INTO events (name, date, participation_fee, event_category) VALUES ($1, $2, $3, $4) RETURNING id', [eventData.eventName, eventData.date, eventData.fee, eventCategory]);
        eventId = created.rows[0].id;
      }

      for (const person of eventData.people) {
        const registered = await client.query(`
          SELECT COALESCE(data->>'Email', data->>'email') AS email FROM imported_data
          WHERE LOWER(COALESCE(data->>'Email', data->>'email')) = LOWER($1)
          ORDER BY id LIMIT 1
        `, [person.email]);
        let participantEmail = registered.rows[0]?.email || person.email.trim();
        if (!registered.rows.length) {
          const minimalProfile = { Name: person.name, Email: participantEmail };
          const profileHash = crypto.createHash('sha256').update(JSON.stringify(minimalProfile)).digest('hex');
          await client.query('INSERT INTO imported_data (data, data_hash) VALUES ($1, $2) ON CONFLICT (data_hash) DO NOTHING', [JSON.stringify(minimalProfile), profileHash]);
        }
        rollupEmails.add(participantEmail);
        await client.query(`
          INSERT INTO event_participation
            (event_id, email, invited, responded, status, attended, paid, amount, free_entry)
          VALUES ($1, $2, TRUE, TRUE, 'accepted', $3, $4, $5, $6)
          ON CONFLICT (event_id, email) DO UPDATE SET
            invited = TRUE, responded = TRUE, status = 'accepted',
            attended = EXCLUDED.attended, paid = EXCLUDED.paid, amount = EXCLUDED.amount,
            free_entry = EXCLUDED.free_entry, updated_at = NOW()
        `, [eventId, participantEmail, person.attended, person.paid, person.amount, person.freeEntry]);

        await client.query(`
          INSERT INTO date_stats
            (event_id, participant_email, attended, likes_given, likes_received, romantic_likes_given, social_likes_given,
             romantic_likes_received, social_likes_received, romantic_matches, social_matches, notes)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'Imported from event data upload')
          ON CONFLICT (event_id, participant_email) DO UPDATE SET
            attended = COALESCE(EXCLUDED.attended, date_stats.attended), likes_given = EXCLUDED.likes_given, likes_received = EXCLUDED.likes_received,
            romantic_likes_given = EXCLUDED.romantic_likes_given, social_likes_given = EXCLUDED.social_likes_given,
            romantic_likes_received = EXCLUDED.romantic_likes_received, social_likes_received = EXCLUDED.social_likes_received,
            romantic_matches = EXCLUDED.romantic_matches, social_matches = EXCLUDED.social_matches,
            notes = EXCLUDED.notes, updated_at = NOW()
        `, [eventId, participantEmail, person.dateAttended, person.romanticLikesGiven + person.socialLikesGiven,
          person.romanticLikesReceived + person.socialLikesReceived, person.romanticLikesGiven, person.socialLikesGiven,
          person.romanticLikesReceived, person.socialLikesReceived, person.romanticMatches, person.socialMatches]);
      }
      await refreshParticipantRollups(client, [...rollupEmails]);
      await client.query('COMMIT');
      res.json({ eventId, eventName: eventData.eventName, participantCount: eventData.people.length, expectedRevenue });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  } catch (error) {
    console.error('Error importing event data:', error);
    res.status(400).json({ error: error.message || 'Could not import event data.' });
  }
});

// Download a prefilled attendance template for one existing event.
app.get('/api/events/:eventId/attendance-template', requireAuth, async (req, res) => {
  try {
    const eventResult = await getPool().query(
      'SELECT id, name, is_failed FROM events WHERE id = $1',
      [req.params.eventId]
    );
    if (!eventResult.rows.length) return res.status(404).send('Event not found.');
    if (eventResult.rows[0].is_failed) return res.status(400).send('Failed events cannot receive attendance results.');

    const participants = await getPool().query(`
      SELECT ep.email,
        (SELECT data->>'Name' FROM imported_data
         WHERE LOWER(COALESCE(data->>'Email', data->>'email')) = LOWER(ep.email)
         ORDER BY id LIMIT 1) AS participant_name
      FROM event_participation ep
      WHERE ep.event_id = $1
      ORDER BY LOWER(ep.email)
    `, [req.params.eventId]);
    const csvValue = value => `"${String(value ?? '').replace(/"/g, '""')}"`;
    const lines = [
      ['Participant Name', 'Participant Email', 'Attended'].map(csvValue).join(','),
      ...participants.rows.map(row => [row.participant_name, row.email, ''].map(csvValue).join(','))
    ];
    const safeName = eventResult.rows[0].name.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'event';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}-attendance-template.csv"`);
    res.send(`\uFEFF${lines.join('\r\n')}`);
  } catch (error) {
    console.error('Error creating attendance template:', error);
    res.status(500).send('Could not create the attendance template.');
  }
});

// Import attendance only for a selected existing event. Other event and date fields stay untouched.
app.post('/api/events/:eventId/attendance-import', requireAuth, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a CSV or Excel attendance file.' });
  const extension = path.extname(req.file.originalname).toLowerCase();
  if (!['.csv', '.xls', '.xlsx'].includes(extension)) {
    return res.status(400).json({ error: 'Choose a CSV (.csv) or Excel (.xls, .xlsx) file.' });
  }

  const normalizeHeader = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const parseAttendance = (value, rowNumber) => {
    const normalized = String(value ?? '').trim().toLowerCase();
    if (['yes', 'y', 'true', '1', 'attended'].includes(normalized)) return true;
    if (['no', 'n', 'false', '0', 'notattended', 'absent'].includes(normalized)) return false;
    throw new Error(`Row ${rowNumber}: Attended must be Yes or No.`);
  };

  try {
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer', raw: false });
    const sheetName = workbook.SheetNames[0];
    if (!sheetName) return res.status(400).json({ error: 'The file has no worksheet.' });
    const sourceRows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: '', raw: false });
    if (!sourceRows.length) return res.status(400).json({ error: 'The file has no participant rows.' });
    const headers = new Set(Object.keys(sourceRows[0]).map(normalizeHeader));
    if (!headers.has('participantemail') && !headers.has('email')) {
      return res.status(400).json({ error: 'The file must include a Participant Email column.' });
    }
    if (!headers.has('attended') && !headers.has('attendedevent') && !headers.has('attendance')) {
      return res.status(400).json({ error: 'The file must include an Attended column with Yes or No for every participant.' });
    }

    const rows = sourceRows.map((source, index) => {
      const values = new Map(Object.entries(source).map(([key, value]) => [normalizeHeader(key), value]));
      const emailValue = values.get('participantemail') ?? values.get('email');
      const attendanceValue = values.get('attended') ?? values.get('attendedevent') ?? values.get('attendance');
      const email = String(emailValue ?? '').trim();
      const rowNumber = index + 2;
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new Error(`Row ${rowNumber}: Enter a valid Participant Email.`);
      }
      return { rowNumber, email, attended: parseAttendance(attendanceValue, rowNumber) };
    });

    const seenEmails = new Set();
    for (const row of rows) {
      const key = row.email.toLowerCase();
      if (seenEmails.has(key)) throw new Error(`Row ${row.rowNumber}: ${row.email} appears more than once.`);
      seenEmails.add(key);
    }

    const validateRows = async (queryable, lockEvent = false) => {
      const eventResult = await queryable.query(
        `SELECT id, name, date, is_failed FROM events WHERE id = $1${lockEvent ? ' FOR UPDATE' : ''}`,
        [req.params.eventId]
      );
      if (!eventResult.rows.length) throw Object.assign(new Error('Selected event was not found.'), { status: 404 });
      const event = eventResult.rows[0];
      if (event.is_failed) throw Object.assign(new Error('Attendance results cannot be uploaded for a failed event.'), { status: 400 });

      const existingResult = await queryable.query(
        'SELECT email FROM event_participation WHERE event_id = $1', [event.id]
      );
      const existingEmails = new Set(existingResult.rows.map(row => String(row.email).toLowerCase()));
      const missingEmails = [...existingEmails].filter(email => !seenEmails.has(email));
      if (missingEmails.length) {
        throw Object.assign(new Error(`The file is missing ${missingEmails.length} participant(s) already on this event roster: ${missingEmails.slice(0, 8).join(', ')}${missingEmails.length > 8 ? ', …' : ''}. Include everyone and mark each Yes or No.`), { status: 400 });
      }

      const participantsResult = await queryable.query(`
        SELECT DISTINCT ON (LOWER(COALESCE(data->>'Email', data->>'email')))
          COALESCE(data->>'Email', data->>'email') AS email
        FROM imported_data
        WHERE LOWER(COALESCE(data->>'Email', data->>'email')) = ANY($1::text[])
        ORDER BY LOWER(COALESCE(data->>'Email', data->>'email')), id
      `, [rows.map(row => row.email.toLowerCase())]);
      const canonicalByEmail = new Map(participantsResult.rows.map(row => [row.email.toLowerCase(), row.email]));
      const unknownEmails = rows.filter(row => !canonicalByEmail.has(row.email.toLowerCase())).map(row => row.email);
      if (unknownEmails.length) {
        throw Object.assign(new Error(`These emails are not in participant data: ${unknownEmails.slice(0, 8).join(', ')}${unknownEmails.length > 8 ? ', …' : ''}. Add or correct the participant records first.`), { status: 400 });
      }
      return { event, canonicalByEmail, existingEmails };
    };

    if (req.body.preview === 'true') {
      const validated = await validateRows(getPool());
      const existingCount = rows.filter(row => validated.existingEmails.has(row.email.toLowerCase())).length;
      return res.json({
        eventId: validated.event.id,
        eventName: validated.event.name,
        eventDate: validated.event.date,
        total: rows.length,
        attended: rows.filter(row => row.attended).length,
        notAttended: rows.filter(row => !row.attended).length,
        newParticipationRecords: rows.length - existingCount
      });
    }
    if (req.body.commit !== 'true') {
      return res.status(400).json({ error: 'Review the attendance preview before saving.' });
    }

    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const validated = await validateRows(client, true);
      for (const row of rows) {
        const canonicalEmail = validated.canonicalByEmail.get(row.email.toLowerCase());
        await client.query(`
          INSERT INTO event_participation (event_id, email, attended)
          VALUES ($1, $2, $3)
          ON CONFLICT (event_id, email) DO UPDATE SET
            attended = EXCLUDED.attended,
            updated_at = NOW()
        `, [validated.event.id, canonicalEmail, row.attended]);
      }
      await refreshParticipantRollups(client, [...validated.canonicalByEmail.values()]);
      await client.query('COMMIT');
      res.json({ eventId: validated.event.id, eventName: validated.event.name, updated: rows.length });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Error importing event attendance:', error);
    res.status(error.status || 400).json({ error: error.message || 'Could not import event attendance.' });
  }
});

// Manually classify every person on one event roster as attended, declined, or no response.
// This only updates event attendance; it does not change poll invitees or date statistics.
app.post('/api/events/:eventId/attendance-manual', requireAuth, async (req, res) => {
  const { mode, lists } = req.body || {};
  if (!['preview', 'commit'].includes(mode)) {
    return res.status(400).json({ error: 'Review the manual results before saving.' });
  }
  if (!lists || typeof lists !== 'object') {
    return res.status(400).json({ error: 'Enter the three email lists.' });
  }

  const parseEmailList = (value, label) => {
    if (typeof value !== 'string') throw Object.assign(new Error(`Enter emails for “${label}” as text.`), { status: 400 });
    const emails = value.split(/[\s,;]+/).map(email => email.trim()).filter(Boolean);
    for (const email of emails) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw Object.assign(new Error(`“${label}” contains an invalid email: ${email}`), { status: 400 });
      }
    }
    return emails;
  };

  try {
    const categories = [
      { key: 'attended', label: 'Attended — Yes', attended: true },
      { key: 'notAttending', label: 'Responded No — did not attend', attended: false },
      { key: 'noResponse', label: 'Did not respond — attendance unknown', attended: null }
    ];
    const rows = categories.flatMap(category => parseEmailList(lists[category.key], category.label)
      .map(email => ({ email, attended: category.attended, category: category.key })));
    const seenEmails = new Set();
    for (const row of rows) {
      const emailKey = row.email.toLowerCase();
      if (seenEmails.has(emailKey)) {
        throw Object.assign(new Error(`${row.email} appears in more than one list. Each person must be in exactly one list.`), { status: 400 });
      }
      seenEmails.add(emailKey);
    }

    const validate = async (queryable, lockEvent = false) => {
      const eventResult = await queryable.query(
        `SELECT id, name, date, is_failed FROM events WHERE id = $1${lockEvent ? ' FOR UPDATE' : ''}`,
        [req.params.eventId]
      );
      if (!eventResult.rows.length) throw Object.assign(new Error('Selected event was not found.'), { status: 404 });
      const event = eventResult.rows[0];
      if (event.is_failed) throw Object.assign(new Error('Attendance results cannot be saved for a failed event.'), { status: 400 });

      const rosterResult = await queryable.query(
        'SELECT email FROM event_participation WHERE event_id = $1', [event.id]
      );
      const roster = new Set(rosterResult.rows.map(row => String(row.email).toLowerCase()));
      if (!roster.size) throw Object.assign(new Error('This event has no participant roster to update.'), { status: 400 });
      const notOnRoster = rows.filter(row => !roster.has(row.email.toLowerCase())).map(row => row.email);
      if (notOnRoster.length) {
        throw Object.assign(new Error(`These emails are not on this event roster: ${notOnRoster.slice(0, 8).join(', ')}${notOnRoster.length > 8 ? ', …' : ''}.`), { status: 400 });
      }
      const missingFromLists = [...roster].filter(email => !seenEmails.has(email));
      if (missingFromLists.length) {
        throw Object.assign(new Error(`Add the ${missingFromLists.length} roster email(s) not included in any list: ${missingFromLists.slice(0, 8).join(', ')}${missingFromLists.length > 8 ? ', …' : ''}.`), { status: 400 });
      }
      const canonicalByEmail = new Map(rosterResult.rows.map(row => [String(row.email).toLowerCase(), row.email]));
      return { event, canonicalByEmail };
    };

    if (mode === 'preview') {
      const validated = await validate(getPool());
      return res.json({
        eventId: validated.event.id,
        eventName: validated.event.name,
        eventDate: validated.event.date,
        total: rows.length,
        attended: rows.filter(row => row.category === 'attended').length,
        notAttending: rows.filter(row => row.category === 'notAttending').length,
        noResponse: rows.filter(row => row.category === 'noResponse').length
      });
    }

    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const validated = await validate(client, true);
      for (const row of rows) {
        const canonicalEmail = validated.canonicalByEmail.get(row.email.toLowerCase());
        await client.query(`
          UPDATE event_participation
          SET attended = $3, updated_at = NOW()
          WHERE event_id = $1 AND LOWER(email) = LOWER($2)
        `, [validated.event.id, canonicalEmail, row.attended]);
      }
      await refreshParticipantRollups(client, rows
        .map(row => validated.canonicalByEmail.get(row.email.toLowerCase())));
      await client.query('COMMIT');
      res.json({
        eventId: validated.event.id,
        eventName: validated.event.name,
        updated: rows.length,
        attended: rows.filter(row => row.category === 'attended').length,
        notAttending: rows.filter(row => row.category === 'notAttending').length,
        noResponse: rows.filter(row => row.category === 'noResponse').length
      });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Error saving manual event attendance:', error);
    res.status(error.status || 400).json({ error: error.message || 'Could not save manual attendance results.' });
  }
});

app.put('/api/events/:eventId/fee', requireAuth, async (req, res) => {
  const fee = Number(req.body?.fee);
  if (!Number.isFinite(fee) || fee < 0 || Math.round(fee * 100) !== fee * 100) return res.status(400).json({ error: 'Fee must be a non-negative amount with up to two decimal places.' });
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const eventResult = await client.query('UPDATE events SET participation_fee = $1, updated_at = NOW() WHERE id = $2 AND is_failed = FALSE RETURNING id, name, date, participation_fee', [fee, req.params.eventId]);
    if (!eventResult.rows.length) {
      const exists = await client.query('SELECT is_failed FROM events WHERE id = $1', [req.params.eventId]);
      await client.query('ROLLBACK');
      return exists.rows.length ? res.status(400).json({ error: 'Failed events cannot have a participation fee.' }) : res.status(404).json({ error: 'Event not found.' });
    }
    const updated = await client.query('UPDATE event_participation SET amount = $1, updated_at = NOW() WHERE event_id = $2 AND paid = TRUE AND free_entry = FALSE RETURNING email', [fee, req.params.eventId]);
    await refreshParticipantRollups(client, updated.rows.map(row => row.email));
    await client.query('COMMIT');
    res.json({ event: eventResult.rows[0], participantsUpdated: updated.rowCount });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error updating event fee:', error);
    res.status(500).json({ error: 'Failed to update event fee.' });
  } finally { client.release(); }
});

// Get event participation
app.get('/api/events/:eventId/participation', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const { eventId } = req.params;
    const result = await pool.query('SELECT * FROM event_participation WHERE event_id = $1', [eventId]);
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching participation:', error);
    res.status(500).json({ error: 'Failed to fetch participation' });
  }
});

// Update event participation
app.put('/api/events/:eventId/participation/:email', requireAuth, async (req, res) => {
  const client = await getPool().connect();
  try {
    const { eventId, email } = req.params;
    const { invited, responded, status, attended, paid, amount, freeEntry, referral, notes } = req.body;
    await client.query('BEGIN');
    const eventRecord = await client.query('SELECT id, is_failed FROM events WHERE id = $1 FOR UPDATE', [eventId]);
    if (!eventRecord.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Event not found.' });
    }
    const failedEvent = eventRecord.rows[0].is_failed;
    if (failedEvent && (paid === true || Number(amount || 0) > 0)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Failed events cannot record payments or revenue.' });
    }
    const registered = await client.query(`
      SELECT COALESCE(data->>'Email', data->>'email') AS email
      FROM imported_data
      WHERE LOWER(COALESCE(data->>'Email', data->>'email')) = LOWER($1)
      ORDER BY id LIMIT 1
    `, [email]);
    if (!registered.rows.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Participant was not found in participant data.' });
    }
    const canonicalEmail = registered.rows[0].email;

    const result = await client.query(`
      INSERT INTO event_participation
      (event_id, email, invited, responded, status, attended, paid, amount, free_entry, referral, notes, invitation_date)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CASE WHEN $3 IS TRUE THEN NOW() ELSE NULL END)
      ON CONFLICT (event_id, email) DO UPDATE SET
        invited = COALESCE($3, invited),
        responded = COALESCE($4, responded),
        status = COALESCE($5, status),
        attended = COALESCE($6, attended),
        paid = COALESCE($7, paid),
        amount = COALESCE($8, amount),
        free_entry = COALESCE($9, free_entry),
        referral = COALESCE($10, referral),
        notes = COALESCE($11, notes),
        invitation_date = CASE
          WHEN $3 IS TRUE AND event_participation.invited IS DISTINCT FROM TRUE THEN NOW()
          ELSE event_participation.invitation_date
        END,
        updated_at = NOW()
      RETURNING *
    `, [eventId, canonicalEmail, invited, responded, status, failedEvent ? false : attended, failedEvent ? false : paid, failedEvent ? 0 : amount, failedEvent ? false : freeEntry, referral, notes]);

    const lastEvent = await client.query(`
      SELECT e.name
      FROM event_participation ep
      JOIN events e ON e.id = ep.event_id
      WHERE LOWER(ep.email) = LOWER($1) AND ep.attended = TRUE
      ORDER BY CASE WHEN e.date ~ '^\\d{4}-\\d{2}-\\d{2}$' THEN e.date::date END DESC NULLS LAST,
               ep.updated_at DESC
      LIMIT 1
    `, [canonicalEmail]);
    await client.query(`
      INSERT INTO participant_metadata (email, last_event_name)
      VALUES ($1, $2)
      ON CONFLICT (email) DO UPDATE SET last_event_name = EXCLUDED.last_event_name, updated_at = NOW()
    `, [canonicalEmail, lastEvent.rows[0]?.name || null]);
    await refreshParticipantRollups(client, [canonicalEmail]);
    await client.query('COMMIT');

    res.json(result.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error updating participation:', error);
    res.status(500).json({ error: 'Failed to update participation' });
  } finally {
    client.release();
  }
});

// Get participant metadata
app.get('/api/participants/metadata', requireAuth, async (req, res) => {
  try {
    const result = await getPool().query('SELECT * FROM participant_metadata ORDER BY email');
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching participant metadata:', error);
    res.status(500).json({ error: 'Failed to fetch participant metadata.' });
  }
});

app.get('/api/participants/:email/metadata', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const { email } = req.params;
    const result = await pool.query('SELECT * FROM participant_metadata WHERE email = $1', [email]);

    if (result.rows.length === 0) {
      // Return default metadata if not exists
      return res.json({
        email,
        status: 'Active',
        tags: [],
        total_attended: 0,
        total_paid: 0,
        reward_tag: null
      });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error fetching participant metadata:', error);
    res.status(500).json({ error: 'Failed to fetch metadata' });
  }
});

// Update participant metadata
app.put('/api/participants/:email/metadata', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const { email } = req.params;
    const { status, phone, tags, internalNotes } = req.body;

    const result = await pool.query(`
      INSERT INTO participant_metadata (email, status, phone, tags, internal_notes)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (email) DO UPDATE SET
        status = COALESCE($2, status),
        phone = COALESCE($3, phone),
        tags = COALESCE($4, tags),
        internal_notes = COALESCE($5, internal_notes),
        updated_at = NOW()
      RETURNING *
    `, [email, status, phone, JSON.stringify(tags || []), internalNotes]);

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating participant metadata:', error);
    res.status(500).json({ error: 'Failed to update metadata' });
  }
});

app.get('/api/participants/activity', requireAuth, async (req, res) => {
  try {
    const result = await getPool().query(`
      WITH participants AS (
        SELECT DISTINCT LOWER(COALESCE(data->>'Email', data->>'email')) AS email_key
        FROM imported_data
        WHERE COALESCE(data->>'Email', data->>'email') IS NOT NULL
      ), invite_activity AS (
        SELECT LOWER(email) AS email_key, MAX(invitation_date) AS last_invited_at
        FROM event_participation
        WHERE invited = TRUE AND invitation_date IS NOT NULL
        GROUP BY LOWER(email)
      ), attendance_ranked AS (
        SELECT LOWER(ep.email) AS email_key, e.date AS last_attended_at,
          ROW_NUMBER() OVER (
            PARTITION BY LOWER(ep.email)
            ORDER BY CASE WHEN e.date::text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN LEFT(e.date::text, 10) END DESC NULLS LAST,
              ep.updated_at DESC
          ) AS position
        FROM event_participation ep
        JOIN events e ON e.id = ep.event_id
        WHERE ep.attended = TRUE AND e.is_failed = FALSE
      )
      SELECT participants.email_key AS email, invite_activity.last_invited_at, attendance_ranked.last_attended_at
      FROM participants
      LEFT JOIN invite_activity ON invite_activity.email_key = participants.email_key
      LEFT JOIN attendance_ranked ON attendance_ranked.email_key = participants.email_key AND attendance_ranked.position = 1
      ORDER BY participants.email_key
    `);
    res.json(result.rows);
  } catch (error) {
    console.error('Error fetching participant activity dates:', error);
    res.status(500).json({ error: 'Failed to fetch participant activity dates.' });
  }
});

// Calculate and apply rewards
app.post('/api/participants/:email/calculate-reward', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const { email } = req.params;

    const result = await pool.query(`
      SELECT total_attended FROM participant_metadata WHERE email = $1
    `, [email]);

    if (result.rows.length === 0) {
      return res.json({ reward: null });
    }

    const attended = result.rows[0].total_attended;
    let reward = null;

    if (attended >= 5) {
      reward = 'FREE EVENT';
    } else if (attended >= 3) {
      reward = '50% OFF';
    }

    await pool.query(`
      UPDATE participant_metadata
      SET reward_tag = $1, updated_at = NOW()
      WHERE email = $2
    `, [reward, email]);

    res.json({ reward, attended });
  } catch (error) {
    console.error('Error calculating reward:', error);
    res.status(500).json({ error: 'Failed to calculate reward' });
  }
});

// Sync Dates page data to Dashboard
app.post('/api/sync-from-dates', requireAuth, async (req, res) => {
  const client = await getPool().connect();
  try {
    const { dateName, people, paymentData, availabilityData } = req.body;
    if (typeof dateName !== 'string' || !dateName.trim() || !Array.isArray(people)) {
      return res.status(400).json({ error: 'An event name and participant list are required.' });
    }
    await client.query('BEGIN');
    const existingEvent = await client.query('SELECT id, is_failed FROM events WHERE LOWER(name) = LOWER($1) LIMIT 1 FOR UPDATE', [dateName.trim()]);
    if (existingEvent.rows[0]?.is_failed) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Failed events cannot receive attendance or payment data.' });
    }

    let eventId;
    if (existingEvent.rows.length) {
      eventId = existingEvent.rows[0].id;
      await client.query('UPDATE events SET updated_at = NOW() WHERE id = $1', [eventId]);
    } else {
      const created = await client.query('INSERT INTO events (name, date) VALUES ($1, NOW()) RETURNING id', [dateName.trim()]);
      eventId = created.rows[0].id;
    }
    const rollupEmails = new Set();

    // Update participation for each person
    for (const person of people) {
      const inputEmail = String(person.Email || person.email || '').trim();
      if (!inputEmail) throw new Error('Every participant needs an email address.');
      const registered = await client.query(`
        SELECT COALESCE(data->>'Email', data->>'email') AS email
        FROM imported_data
        WHERE LOWER(COALESCE(data->>'Email', data->>'email')) = LOWER($1)
        ORDER BY id LIMIT 1
      `, [inputEmail]);
      if (!registered.rows.length) throw new Error(`Participant ${inputEmail} was not found in participant data.`);
      const email = registered.rows[0].email;
      const responseData = paymentData?.[inputEmail] || paymentData?.[email] || {};
      const paid = Boolean(responseData.paid);
      const amount = Number(responseData.amount || 0);
      const availability = availabilityData?.[inputEmail] || availabilityData?.[email] || '';

      const attended = availability !== 'D';
      const declined = availability === 'D';

      await client.query(`
        INSERT INTO event_participation
        (event_id, email, invited, responded, status, attended, paid, amount)
        VALUES ($1, $2, true, $3, $4, $5, $6, $7)
        ON CONFLICT (event_id, email) DO UPDATE SET
          invited = true,
          responded = $3,
          status = $4,
          attended = $5,
          paid = $6,
          amount = $7,
          updated_at = NOW()
      `, [eventId, email, !!availability, declined ? 'declined' : 'accepted', attended, paid, amount]);
      rollupEmails.add(email);
    }

    await refreshParticipantRollups(client, [...rollupEmails]);
    await client.query('COMMIT');
    res.json({ success: true, eventId });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error syncing from Dates:', error);
    res.status(500).json({ error: 'Failed to sync data' });
  } finally {
    client.release();
  }
});

// Sync Dashboard data back to Dates page format
app.get('/api/sync-to-dates/:eventName', requireAuth, async (req, res) => {
  try {
    const pool = getPool();
    const { eventName } = req.params;

    const result = await pool.query(`
      SELECT ep.*, e.name, e.date FROM event_participation ep
      JOIN events e ON ep.event_id = e.id
      WHERE e.name = $1
    `, [eventName]);

    const syncData = {
      dateName: eventName,
      people: result.rows.map(row => ({
        Email: row.email,
        'Staying in Berlin': row.attended ? 'Yes' : 'No'
      })),
      paymentData: {},
      availabilityData: {}
    };

    result.rows.forEach(row => {
      syncData.paymentData[row.email] = {
        paid: row.paid,
        amount: row.amount
      };
      syncData.availabilityData[row.email] = row.status === 'declined' ? 'D' : row.status === 'accepted' ? 'A' : 'waiting';
    });

    res.json(syncData);
  } catch (error) {
    console.error('Error syncing to Dates:', error);
    res.status(500).json({ error: 'Failed to sync data' });
  }
});

// Get comprehensive dashboard stats
app.get('/api/dashboard-stats', requireAuth, async (req, res) => {
  try {
    const pool = getPool();

    const participantsResult = await pool.query('SELECT data FROM imported_data');
    const totalParticipants = participantsResult.rows.length;

    const metadataResult = await pool.query("SELECT COUNT(*) as count FROM participant_metadata WHERE LOWER(COALESCE(status, '')) = 'active'");
    const activeParticipants = parseInt(metadataResult.rows[0].count);

    const eventsResult = await pool.query('SELECT COUNT(*) as count FROM events');
    const totalEvents = parseInt(eventsResult.rows[0].count);

    const revenueResult = await pool.query('SELECT SUM(ep.amount) as total FROM event_participation ep JOIN events e ON e.id = ep.event_id WHERE ep.paid = true AND e.is_failed = false');
    const totalRevenue = revenueResult.rows[0].total || 0;

    const referralsResult = await pool.query('SELECT COUNT(*) as count FROM event_participation WHERE referral = true AND attended = true');
    const referralAttendees = parseInt(referralsResult.rows[0].count);
    const participationResult = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE invited = true)::int AS invited,
        COUNT(*) FILTER (WHERE responded = true)::int AS responded,
        COUNT(*) FILTER (WHERE attended = true)::int AS attended
      FROM event_participation
    `);

    res.json({
      totalParticipants,
      activeParticipants,
      totalEvents,
      totalRevenue: parseFloat(totalRevenue),
      referralAttendees,
      invited: participationResult.rows[0].invited,
      responded: participationResult.rows[0].responded,
      attended: participationResult.rows[0].attended
    });
  } catch (error) {
    console.error('Error fetching dashboard stats:', error);
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

// ===== API: Quiz =====

app.post('/api/quizzes', async (req, res) => {
  // Optional authentication for admin creation
  if (!req.body.title) {
    return res.status(400).json({ error: 'Title is required' });
  }
  // Note: In production, you may want to add requireAuth here
  try {
    const { title, description, required_score_percent, reward_location, reward_address, meeting_time, questions } = req.body;
    const pool = getPool();
    const quizId = uuidv4();

    // Insert quiz
    await pool.query(
      `INSERT INTO quizzes (id, title, description, required_score_percent, reward_location, reward_address, meeting_time)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [quizId, title, description || null, required_score_percent || 100, reward_location || null, reward_address || null, meeting_time || null]
    );

    // Insert questions and options
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const result = await pool.query(
        `INSERT INTO quiz_questions (quiz_id, question_text, correct_answer, explanation, display_order)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [quizId, q.question_text, q.correct_answer, q.explanation || null, i]
      );

      const questionId = result.rows[0].id;

      // Insert options
      for (const [letter, text] of Object.entries(q.options)) {
        await pool.query(
          `INSERT INTO quiz_options (question_id, option_letter, option_text)
           VALUES ($1, $2, $3)`,
          [questionId, letter, text]
        );
      }
    }

    res.json({ id: quizId, message: 'Quiz created successfully' });
  } catch (error) {
    console.error('Error creating quiz:', error);
    res.status(500).json({ error: 'Failed to create quiz' });
  }
});

app.get('/api/quizzes/:quizId', async (req, res) => {
  try {
    const { quizId } = req.params;
    const pool = getPool();

    const quizResult = await pool.query(
      'SELECT id, title, description, required_score_percent FROM quizzes WHERE id = $1',
      [quizId]
    );
    if (quizResult.rows.length === 0) {
      return res.status(404).json({ error: 'Quiz not found' });
    }

    const quiz = quizResult.rows[0];

    const questionsResult = await pool.query(
      `SELECT id, question_text FROM quiz_questions WHERE quiz_id = $1 ORDER BY display_order ASC`,
      [quizId]
    );

    const questions = await Promise.all(questionsResult.rows.map(async (q) => {
      const optionsResult = await pool.query(
        `SELECT * FROM quiz_options WHERE question_id = $1 ORDER BY option_letter ASC`,
        [q.id]
      );

      const options = {};
      optionsResult.rows.forEach(opt => {
        options[opt.option_letter] = opt.option_text;
      });

      return {
        id: q.id,
        question_text: q.question_text,
        options
      };
    }));

    res.json({
      ...quiz,
      questions
    });
  } catch (error) {
    console.error('Error fetching quiz:', error);
    res.status(500).json({ error: 'Failed to fetch quiz' });
  }
});

app.get('/api/admin/quizzes/:quizId', requireAuth, async (req, res) => {
  try {
    const { quizId } = req.params;
    const pool = getPool();
    const quizResult = await pool.query('SELECT * FROM quizzes WHERE id = $1', [quizId]);
    if (quizResult.rows.length === 0) {
      return res.status(404).json({ error: 'Quiz not found' });
    }

    const questionsResult = await pool.query(
      'SELECT * FROM quiz_questions WHERE quiz_id = $1 ORDER BY display_order ASC',
      [quizId]
    );
    const questions = await Promise.all(questionsResult.rows.map(async (question) => {
      const optionsResult = await pool.query(
        'SELECT option_letter, option_text FROM quiz_options WHERE question_id = $1 ORDER BY option_letter ASC',
        [question.id]
      );
      const options = {};
      optionsResult.rows.forEach((option) => {
        options[option.option_letter] = option.option_text;
      });
      return {
        id: question.id,
        question_text: question.question_text,
        options,
        correct_answer: question.correct_answer,
        explanation: question.explanation
      };
    }));

    res.json({ ...quizResult.rows[0], questions });
  } catch (error) {
    console.error('Error fetching admin quiz:', error);
    res.status(500).json({ error: 'Failed to fetch quiz' });
  }
});

app.post('/api/quiz-answer/:quizId', async (req, res) => {
  try {
    const { quizId } = req.params;
    const { voter_token, question_id, selected_answer } = req.body;

    if (!voter_token || !question_id || !selected_answer) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const pool = getPool();

    // Get correct answer
    const questionResult = await pool.query(
      'SELECT correct_answer FROM quiz_questions WHERE id = $1',
      [question_id]
    );

    if (questionResult.rows.length === 0) {
      return res.status(404).json({ error: 'Question not found' });
    }

    const correct_answer = questionResult.rows[0].correct_answer;
    const is_correct = selected_answer.toUpperCase() === correct_answer;

    // Upsert answer
    await pool.query(
      `INSERT INTO quiz_submissions (quiz_id, voter_token, question_id, selected_answer, is_correct)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (quiz_id, voter_token, question_id) DO UPDATE SET
         selected_answer = $4,
         is_correct = $5,
         submitted_at = NOW()`,
      [quizId, voter_token, question_id, selected_answer.toUpperCase(), is_correct]
    );

    res.json({ success: true });
  } catch (error) {
    console.error('Error recording answer:', error);
    res.status(500).json({ error: 'Failed to record answer' });
  }
});

app.get('/api/quiz-progress/:quizId', async (req, res) => {
  try {
    const { quizId } = req.params;
    const { voter_token } = req.query;

    if (!voter_token) {
      return res.status(400).json({ error: 'voter_token required' });
    }

    const pool = getPool();

    // Get total questions
    const totalResult = await pool.query(
      'SELECT COUNT(*) as count FROM quiz_questions WHERE quiz_id = $1',
      [quizId]
    );
    const totalQuestions = parseInt(totalResult.rows[0].count);

    // Get submitted answers
    const submittedResult = await pool.query(
      `SELECT COUNT(*) as count, SUM(CASE WHEN is_correct THEN 1 ELSE 0 END) as correct
       FROM quiz_submissions WHERE quiz_id = $1 AND voter_token = $2`,
      [quizId, voter_token]
    );

    const submitted = parseInt(submittedResult.rows[0].count);
    const correct = parseInt(submittedResult.rows[0].correct || 0);
    const percent = totalQuestions > 0 ? Math.round((correct / totalQuestions) * 100) : 0;
    const quizResult = await pool.query(
      'SELECT required_score_percent FROM quizzes WHERE id = $1',
      [quizId]
    );
    if (quizResult.rows.length === 0) {
      return res.status(404).json({ error: 'Quiz not found' });
    }
    const allAnswered = submitted === totalQuestions;
    const completed = allAnswered && percent >= (quizResult.rows[0].required_score_percent || 100);
    const answersResult = await pool.query(
      'SELECT question_id, selected_answer FROM quiz_submissions WHERE quiz_id = $1 AND voter_token = $2',
      [quizId, voter_token]
    );
    const answers = Object.fromEntries(answersResult.rows.map((row) => [row.question_id, row.selected_answer]));

    res.json({
      total_questions: totalQuestions,
      submitted_answers: submitted,
      answers,
      all_answered: allAnswered,
      completed,
      correct_answers: completed ? correct : null,
      percent_correct: completed ? percent : null
    });
  } catch (error) {
    console.error('Error fetching quiz progress:', error);
    res.status(500).json({ error: 'Failed to fetch progress' });
  }
});

app.get('/api/quiz-completion/:quizId', async (req, res) => {
  try {
    const { quizId } = req.params;
    const { voter_token } = req.query;

    if (!voter_token) {
      return res.status(400).json({ error: 'voter_token required' });
    }

    const pool = getPool();

    // Get quiz info
    const quizResult = await pool.query('SELECT * FROM quizzes WHERE id = $1', [quizId]);
    if (quizResult.rows.length === 0) {
      return res.status(404).json({ error: 'Quiz not found' });
    }

    const quiz = quizResult.rows[0];

    // Get total questions
    const totalResult = await pool.query(
      'SELECT COUNT(*) as count FROM quiz_questions WHERE quiz_id = $1',
      [quizId]
    );
    const totalQuestions = parseInt(totalResult.rows[0].count);

    // Get submitted answers
    const submittedResult = await pool.query(
      `SELECT COUNT(*) as count, SUM(CASE WHEN is_correct THEN 1 ELSE 0 END) as correct
       FROM quiz_submissions WHERE quiz_id = $1 AND voter_token = $2`,
      [quizId, voter_token]
    );

    const submitted = parseInt(submittedResult.rows[0].count);
    const correct = parseInt(submittedResult.rows[0].correct || 0);
    const percent = totalQuestions > 0 ? Math.round((correct / totalQuestions) * 100) : 0;

    const isCompleted = submitted === totalQuestions && percent >= (quiz.required_score_percent || 100);

    res.json({
      completed: isCompleted,
      reward_location: isCompleted ? quiz.reward_location : null,
      reward_address: isCompleted ? quiz.reward_address : null,
      meeting_time: isCompleted ? quiz.meeting_time : null
    });
  } catch (error) {
    console.error('Error checking quiz completion:', error);
    res.status(500).json({ error: 'Failed to check completion' });
  }
});

// Update quiz question
app.put('/api/quiz-questions/:questionId', requireAuth, async (req, res) => {
  try {
    const { questionId } = req.params;
    const { question_text, correct_answer, explanation } = req.body;
    const pool = getPool();

    const result = await pool.query(
      `UPDATE quiz_questions
       SET question_text = $1, correct_answer = $2, explanation = $3
       WHERE id = $4 RETURNING *`,
      [question_text, correct_answer, explanation, questionId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Question not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating question:', error);
    res.status(500).json({ error: 'Failed to update question' });
  }
});

// Update quiz option
app.put('/api/quiz-options/:optionId', requireAuth, async (req, res) => {
  try {
    const { optionId } = req.params;
    const { option_text } = req.body;
    const pool = getPool();

    const result = await pool.query(
      `UPDATE quiz_options
       SET option_text = $1
       WHERE id = $2 RETURNING *`,
      [option_text, optionId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Option not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating option:', error);
    res.status(500).json({ error: 'Failed to update option' });
  }
});

export async function startServer() {
  await initializeDatabase();
  const pool = getPool();
  const existingQuiz = await pool.query('SELECT id FROM quizzes WHERE id = $1', [QUIZ_ID]);
  if (existingQuiz.rows.length === 0) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO quizzes (id, title, description, required_score_percent, reward_location, reward_address, meeting_time)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [QUIZ_ID, quizData.title, quizData.description, quizData.required_score_percent,
          quizData.reward_location, quizData.reward_address, quizData.meeting_time]
      );
      for (const [questionIndex, question] of quizData.questions.entries()) {
        const inserted = await client.query(
          `INSERT INTO quiz_questions (quiz_id, question_text, correct_answer, explanation, display_order)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [QUIZ_ID, question.question_text, question.correct_answer, question.explanation || null, questionIndex]
        );
        for (const [letter, optionText] of Object.entries(question.options)) {
          await client.query(
            'INSERT INTO quiz_options (question_id, option_letter, option_text) VALUES ($1, $2, $3)',
            [inserted.rows[0].id, letter, optionText]
          );
        }
      }
      await client.query('COMMIT');
      console.log(`Initialized built-in quiz ${QUIZ_ID}`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  const sessionCleanup = setInterval(() => {
    getPool().query('DELETE FROM app_sessions WHERE expire <= NOW()')
      .catch((error) => console.error('Failed to clean expired sessions:', error));
  }, 15 * 60 * 1000);
  sessionCleanup.unref();

  return app.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startServer().catch((error) => {
    console.error('Failed to initialize database:', error);
    process.exit(1);
  });
}
