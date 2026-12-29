const express = require('express');
const http = require('http');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const cors = require('cors');
const dotenv = require('dotenv');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('./pg-sqlite');
const { redactDatabaseUrl } = Database;
const { Server } = require('socket.io');

// Load .env from the project folder (works even if process is started from another cwd)
dotenv.config({ path: path.join(__dirname, '.env') });
dotenv.config(); // also allow default lookup

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  maxHttpBufferSize: 25 * 1024 * 1024, // default 1 MB silently killed shared-file messages
  pingInterval: 20000,
  pingTimeout: 30000
});

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'Jinjin28821.';
// Supabase/Postgres. Session pooler or direct connection (port 5432), not the 6543 transaction pooler.
const DATABASE_URL = process.env.DATABASE_URL || process.env.SUPABASE_DB_URL || '';

// Contabo / Nginx reverse proxy
app.set('trust proxy', 1);

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));


app.get('/api/health', (req, res) => {
  const admins = [];
  let i = 1;
  while (process.env[`SUPER_ADMIN_${i}_USERNAME`]) {
    admins.push(process.env[`SUPER_ADMIN_${i}_USERNAME`]);
    i++;
  }
  let dbOk = false;
  try {
    usersDb.prepare('SELECT 1').get();
    dbOk = true;
  } catch (e) {}
  res.json({
    ok: true,
    time: new Date().toISOString(),
    db: dbOk ? 'ok' : 'fail',
    dbDriver: 'postgres',
    dbPath: redactDatabaseUrl(DATABASE_URL),
    envLoaded: Boolean(process.env.JWT_SECRET) || admins.length > 0,
    superAdminsConfigured: admins,
    node: process.version,
    cwd: process.cwd(),
    dirname: __dirname
  });
});

app.get('/platform', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'platform.html'));
});

const uploadDir = path.join(__dirname, 'public/uploads');
if (!fs.existsSync(uploadDir)) {
  try {
    fs.mkdirSync(uploadDir, { recursive: true });
  } catch (e) {
    console.error('Could not create uploads dir:', uploadDir, e.message);
  }
}
// Ensure public root exists for static serving of /uploads
const publicDir = path.join(__dirname, 'public');
if (!fs.existsSync(publicDir)) {
  try { fs.mkdirSync(publicDir, { recursive: true }); } catch (e) {}
}

function safeUploadFilename(originalName) {
  const base = path.basename(String(originalName || 'file'));
  const cleaned = base
    .replace(/[^\w.\-()+ ]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 120) || 'file';
  const ext = path.extname(cleaned).slice(0, 12);
  const stem = path.basename(cleaned, ext).slice(0, 80) || 'file';
  return Date.now() + '-' + stem + ext;
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    try {
      if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
    } catch (e) {}
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => cb(null, safeUploadFilename(file.originalname))
});
const upload = multer({
  storage,
  limits: { fileSize: 12 * 1024 * 1024 }, // 12 MB profile / general uploads
  fileFilter: (req, file, cb) => {
    // Accept images for avatar/staff registration; also allow generic for other routes that reuse `upload`
    const name = String(file.originalname || '').toLowerCase();
    const mime = String(file.mimetype || '').toLowerCase();
    const isImage = mime.startsWith('image/') || /\.(jpe?g|png|gif|webp|bmp|svg)$/i.test(name);
    // Let non-image through for share-file style routes that share this multer instance cautiously —
    // image routes check req.file + mime themselves.
    if (!file) return cb(null, false);
    cb(null, true);
  }
});

/** Multer error → JSON (prevents opaque "server error" / HTML 500 on photo upload) */
function multerSingle(field) {
  return function (req, res, next) {
    upload.single(field)(req, res, function (err) {
      if (!err) return next();
      console.error('Multer error:', err.code || err.message, err);
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ msg: 'Image too large. Maximum size is 12 MB.' });
      }
      if (err instanceof multer.MulterError) {
        return res.status(400).json({ msg: 'Upload failed: ' + (err.message || err.code) });
      }
      return res.status(400).json({ msg: 'Upload failed: ' + (err.message || 'invalid file') });
    });
  };
}

const usersDb = new Database(DATABASE_URL);

usersDb.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL UNIQUE,
    password TEXT NOT NULL,
    name TEXT NOT NULL,
    school TEXT DEFAULT 'Not specified',
    role TEXT NOT NULL DEFAULT 'student',
    bio TEXT DEFAULT '',
    image TEXT DEFAULT '',
    joined TEXT NOT NULL
  );
`);

const columns = usersDb.prepare(`PRAGMA table_info(users)`).all().map(c => c.name);
if (!columns.includes('bio')) {
  usersDb.exec(`ALTER TABLE users ADD COLUMN bio TEXT DEFAULT ''`);
}
if (!columns.includes('image')) {
  usersDb.exec(`ALTER TABLE users ADD COLUMN image TEXT DEFAULT ''`);
}
if (!columns.includes('grade')) {
  usersDb.exec(`ALTER TABLE users ADD COLUMN grade TEXT DEFAULT ''`);
}
if (!columns.includes('owner_staff_id')) {
  usersDb.exec(`ALTER TABLE users ADD COLUMN owner_staff_id INTEGER`);
}
if (!columns.includes('phone')) {
  usersDb.exec(`ALTER TABLE users ADD COLUMN phone TEXT DEFAULT ''`);
}
if (!columns.includes('subjects')) {
  usersDb.exec(`ALTER TABLE users ADD COLUMN subjects TEXT DEFAULT '[]'`);
}

// Students following staff (also appear on that staff's student list)
usersDb.exec(`
  CREATE TABLE IF NOT EXISTS staff_follows (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL,
    staff_id INTEGER NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(student_id, staff_id)
  );
`);
try {
  usersDb.exec(`CREATE INDEX IF NOT EXISTS idx_staff_follows_staff ON staff_follows(staff_id)`);
  usersDb.exec(`CREATE INDEX IF NOT EXISTS idx_staff_follows_student ON staff_follows(student_id)`);
} catch (e) {}

/* ===================== CO-STAFF TEAM (built in; no extra file needed) ===================== */
const installStaffHub = (function () {
  const module = { exports: {} };
  /**
   * staff-hub.js — Co-staff team.
   *
   *   A staff member can add Co-staff under them. They get full control over their co-staff (and over their co-staff's
   *   students) and nothing else. A co-staff is a staff account that is limited to class activities: they cannot add
   *   students, cannot add staff/co-staff, and cannot manage anyone.
   *
   * Installed below (built into server.js).
   */
  module.exports = function installStaffHub(ctx) {
    const { app, usersDb, jwt, JWT_SECRET, bcrypt, resolveStaffDbId } = ctx;
    const env = ctx.env || process.env;
    const MAX_COSTAFF = Math.max(1, Number(env.MAX_COSTAFF_PER_STAFF || 25));

    // ------------------------------------------------------------------ migrations
    (function migrate() {
      const cols = usersDb.prepare(`PRAGMA table_info(users)`).all().map((c) => c.name);
      const add = (name, ddl) => { if (!cols.includes(name)) usersDb.exec(`ALTER TABLE users ADD COLUMN ${name} ${ddl}`); };
      add('parent_staff_id', 'INTEGER');          // set => this account is a co-staff of that staff member
      add('is_costaff', 'INTEGER DEFAULT 0');
      add('is_disabled', 'INTEGER DEFAULT 0');
      try { usersDb.exec(`CREATE INDEX IF NOT EXISTS idx_users_parent ON users(parent_staff_id)`); } catch (e) {}
    })();

    // ------------------------------------------------------------------ helpers
    const httpErr = (status, msg) => { const e = new Error(msg); e.status = status; return e; };
    const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
    const parseJsonArr = (v) => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } };
    const subjectsFrom = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((s) => clean(s, 40)).filter(Boolean).slice(0, 12);
    const coStaffIds = (staffId) => usersDb.prepare(`SELECT id FROM users WHERE parent_staff_id = ?`).all(Number(staffId)).map((r) => Number(r.id));
    const publicUser = (u) => ({
      id: u.id, name: u.name, username: u.username, email: u.email, phone: u.phone || '', school: u.school || '',
      bio: u.bio || '', subjects: parseJsonArr(u.subjects), image: u.image || '',
      disabled: !!u.is_disabled, isCoStaff: !!u.is_costaff, parentStaffId: u.parent_staff_id || null, joined: u.joined || ''
    });

    function needStaff(req, { primary = false } = {}) {
      const token = String(req.headers.authorization || '').split(' ')[1];
      if (!token) throw httpErr(401, 'Login required');
      let decoded;
      try { decoded = jwt.verify(token, JWT_SECRET); } catch (e) { throw httpErr(401, 'Invalid token'); }
      if (String(decoded.role || '').toLowerCase() !== 'staff') throw httpErr(403, 'Staff only');
      const id = resolveStaffDbId(decoded);
      const row = id ? usersDb.prepare(`SELECT * FROM users WHERE id = ?`).get(id) : null;
      if (!row) throw httpErr(403, 'Staff profile not found');
      if (row.is_disabled) throw httpErr(403, 'This account has been disabled');
      if (primary && row.is_costaff) throw httpErr(403, 'Co-staff accounts cannot do this');
      return { id: Number(id), row };
    }
    const wrap = (fn) => async (req, res) => {
      try { await fn(req, res); }
      catch (e) {
        if ((e.status || 500) >= 500) console.error('[staff-hub]', req.method, req.path, e);
        res.status(e.status || 500).json({ msg: e.message || 'Server error' });
      }
    };

    // A disabled co-staff is locked out of the whole API immediately (cached a few seconds to stay cheap)
    const disabledCache = new Map();
    app.use('/api', (req, res, next) => {
      try {
        const token = String(req.headers.authorization || '').split(' ')[1];
        if (!token) return next();
        const decoded = jwt.verify(token, JWT_SECRET);
        if (String(decoded.role || '').toLowerCase() !== 'staff' || !Number(decoded.id)) return next();
        const id = Number(decoded.id);
        let c = disabledCache.get(id);
        if (!c || Date.now() - c.t > 8000) {
          const r = usersDb.prepare(`SELECT is_disabled FROM users WHERE id = ?`).get(id);
          c = { t: Date.now(), d: !!(r && r.is_disabled) };
          disabledCache.set(id, c);
        }
        if (c.d) return res.status(403).json({ msg: 'This account has been disabled by your lead staff member.' });
      } catch (e) { /* the routes handle bad tokens themselves */ }
      next();
    });

    // ------------------------------------------------------------------ who am I (drives what the page shows)
    app.get('/api/staff/me/context', wrap(async (req, res) => {
      const a = needStaff(req);
      const co = a.row.is_costaff ? [] : coStaffIds(a.id);
      res.json({
        isCoStaff: !!a.row.is_costaff, parentStaffId: a.row.parent_staff_id || null,
        coStaffCount: co.length, canAddCoStaff: !a.row.is_costaff, canManageStudents: !a.row.is_costaff
      });
    }));

    // ------------------------------------------------------------------ team management (lead staff only)
    app.get('/api/staff/costaffs', wrap(async (req, res) => {
      const a = needStaff(req, { primary: true });
      const rows = usersDb.prepare(`SELECT * FROM users WHERE parent_staff_id = ? ORDER BY lower(name)`).all(a.id);
      const out = rows.map((u) => {
        const n = usersDb.prepare(`
          SELECT COUNT(*) AS c FROM users WHERE role = 'student'
            AND (owner_staff_id = ? OR id IN (SELECT student_id FROM staff_follows WHERE staff_id = ?))
        `).get(u.id, u.id);
        return Object.assign(publicUser(u), { studentCount: n ? Number(n.c) : 0 });
      });
      res.json({ costaffs: out, max: MAX_COSTAFF });
    }));

    app.post('/api/staff/costaffs', wrap(async (req, res) => {
      const a = needStaff(req, { primary: true });
      const b = req.body || {};
      const name = clean(b.name, 80), email = clean(b.email, 120).toLowerCase(), phone = clean(b.phone, 30);
      const username = clean(b.username, 30).toLowerCase().replace(/\s+/g, '');
      const password = String(b.password || '');
      const subjects = subjectsFrom(b.subjects);
      if (name.length < 2) throw httpErr(400, 'Full name is required');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw httpErr(400, 'A valid email is required');
      if (phone.replace(/\D/g, '').length < 7) throw httpErr(400, 'A valid phone number is required');
      if (!/^[a-z0-9._-]{3,30}$/.test(username)) throw httpErr(400, 'Username: 3-30 letters, numbers, dot, dash or underscore');
      if (password.length < 6) throw httpErr(400, 'Password must be at least 6 characters');
      if (!subjects.length) throw httpErr(400, 'Add at least one subject this co-staff will teach');
      if (coStaffIds(a.id).length >= MAX_COSTAFF) throw httpErr(400, 'You have reached the maximum number of co-staff (' + MAX_COSTAFF + ')');
      if (usersDb.prepare(`SELECT id FROM users WHERE lower(email) = ?`).get(email)) throw httpErr(409, 'A user with this email already exists');
      if (usersDb.prepare(`SELECT id FROM users WHERE lower(username) = ?`).get(username)) throw httpErr(409, 'Username already taken');
      const hash = await bcrypt.hash(password, 10);
      const info = usersDb.prepare(`
        INSERT INTO users (username, email, password, name, school, role, bio, image, joined, phone, subjects, parent_staff_id, is_costaff, is_disabled)
        VALUES (?, ?, ?, ?, ?, 'staff', ?, '', ?, ?, ?, ?, 1, 0)
      `).run(username, email, hash, name, clean(b.school, 120) || a.row.school || 'Not specified', clean(b.bio, 600),
        new Date().toISOString().slice(0, 10), phone, JSON.stringify(subjects), a.id);
      const u = usersDb.prepare(`SELECT * FROM users WHERE id = ?`).get(info.lastInsertRowid);
      res.status(201).json({ msg: 'Co-staff added. They can log in now with their username and password.', costaff: publicUser(u) });
    }));

    const ownCoStaff = (a, id) => {
      const u = usersDb.prepare(`SELECT * FROM users WHERE id = ? AND parent_staff_id = ?`).get(Number(id), a.id);
      if (!u) throw httpErr(404, 'Co-staff not found in your team');
      return u;
    };

    app.put('/api/staff/costaffs/:id', wrap(async (req, res) => {
      const a = needStaff(req, { primary: true });
      const u = ownCoStaff(a, req.params.id);
      const b = req.body || {};
      const sets = [], vals = [];
      if (b.name != null) { const v = clean(b.name, 80); if (v.length < 2) throw httpErr(400, 'Name too short'); sets.push('name = ?'); vals.push(v); }
      if (b.phone != null) { sets.push('phone = ?'); vals.push(clean(b.phone, 30)); }
      if (b.bio != null) { sets.push('bio = ?'); vals.push(clean(b.bio, 600)); }
      if (b.subjects != null) { sets.push('subjects = ?'); vals.push(JSON.stringify(subjectsFrom(b.subjects))); }
      if (b.disabled != null) { sets.push('is_disabled = ?'); vals.push(b.disabled ? 1 : 0); disabledCache.delete(u.id); }
      if (b.password) {
        if (String(b.password).length < 6) throw httpErr(400, 'Password must be at least 6 characters');
        sets.push('password = ?'); vals.push(await bcrypt.hash(String(b.password), 10));
      }
      if (!sets.length) throw httpErr(400, 'Nothing to update');
      usersDb.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals, u.id);
      res.json({ msg: 'Co-staff updated', costaff: publicUser(usersDb.prepare(`SELECT * FROM users WHERE id = ?`).get(u.id)) });
    }));

    app.delete('/api/staff/costaffs/:id', wrap(async (req, res) => {
      const a = needStaff(req, { primary: true });
      const u = ownCoStaff(a, req.params.id);
      usersDb.prepare(`UPDATE users SET owner_staff_id = ? WHERE owner_staff_id = ?`).run(a.id, u.id);   // their students come back to you
      try { usersDb.prepare(`DELETE FROM staff_follows WHERE staff_id = ?`).run(u.id); } catch (e) {}
      usersDb.prepare(`DELETE FROM users WHERE id = ? AND parent_staff_id = ?`).run(u.id, a.id);
      disabledCache.delete(u.id);
      res.json({ msg: 'Co-staff removed. Their students were moved to you.' });
    }));

    app.get('/api/staff/costaffs/:id/students', wrap(async (req, res) => {
      const a = needStaff(req, { primary: true });
      const u = ownCoStaff(a, req.params.id);
      const rows = usersDb.prepare(`
        SELECT id, name, username, email, phone, school, grade, owner_staff_id, joined FROM users
        WHERE role = 'student' AND (owner_staff_id = ? OR id IN (SELECT student_id FROM staff_follows WHERE staff_id = ?))
        ORDER BY lower(name)
      `).all(u.id, u.id);
      res.json({ costaff: publicUser(u), students: rows });
    }));

    // Move a student within your team: to a co-staff, or back to yourself (staffId = "me")
    app.post('/api/staff/costaffs/assign-student', wrap(async (req, res) => {
      const a = needStaff(req, { primary: true });
      const studentId = Number((req.body || {}).studentId);
      const target = (req.body || {}).staffId === 'me' ? a.id : Number((req.body || {}).staffId);
      const scope = [a.id, ...coStaffIds(a.id)];
      if (!scope.includes(target)) throw httpErr(403, 'You can only assign within your own team');
      const st = usersDb.prepare(`SELECT id, owner_staff_id FROM users WHERE id = ? AND role = 'student'`).get(studentId);
      if (!st) throw httpErr(404, 'Student not found');
      const follows = usersDb.prepare(`SELECT 1 AS x FROM staff_follows WHERE student_id = ? AND staff_id IN (${scope.map(() => '?').join(',')})`).get(studentId, ...scope);
      if (!scope.includes(Number(st.owner_staff_id)) && !follows) throw httpErr(403, 'That student is not in your team');
      usersDb.prepare(`UPDATE users SET owner_staff_id = ? WHERE id = ?`).run(target, studentId);
      res.json({ msg: 'Student moved' });
    }));

    return { coStaffIds };
  };
  return module.exports;
})();

// Co-staff team (staff can add co-staff who are limited to class activities)
try {
  installStaffHub({ app, usersDb, jwt, JWT_SECRET, bcrypt, resolveStaffDbId, isAdminLikeRole });
  console.log('[staff-hub] co-staff team ready');
} catch (e) {
  console.error('[staff-hub] FAILED to start:', e);
}

// Assessments / scores table
usersDb.exec(`
  CREATE TABLE IF NOT EXISTS assessments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER,
    student_name TEXT NOT NULL,
    grade TEXT,
    subject TEXT NOT NULL,
    score REAL NOT NULL,
    supposed_score REAL NOT NULL,
    percentage REAL NOT NULL,
    assessed_at TEXT NOT NULL,
    uploaded_by TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );
`);

// ===================== QUIZZES =====================
usersDb.exec(`
  CREATE TABLE IF NOT EXISTS quizzes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    subject TEXT DEFAULT 'Quiz',
    creator_id INTEGER NOT NULL,
    creator_role TEXT DEFAULT 'staff',
    creator_name TEXT DEFAULT '',
    enabled INTEGER DEFAULT 0,
    source_file TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );
`);
usersDb.exec(`
  CREATE TABLE IF NOT EXISTS quiz_questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    quiz_id INTEGER NOT NULL,
    qtype TEXT NOT NULL DEFAULT 'objective',
    prompt TEXT NOT NULL,
    options_json TEXT DEFAULT '[]',
    correct_answer TEXT DEFAULT '',
    points REAL DEFAULT 1,
    sort_order INTEGER DEFAULT 0
  );
`);
usersDb.exec(`
  CREATE TABLE IF NOT EXISTS quiz_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    quiz_id INTEGER NOT NULL,
    student_id INTEGER NOT NULL,
    student_name TEXT DEFAULT '',
    score REAL NOT NULL,
    supposed_score REAL NOT NULL,
    percentage REAL NOT NULL,
    answers_json TEXT DEFAULT '{}',
    submitted_at TEXT DEFAULT (datetime('now')),
    UNIQUE(quiz_id, student_id)
  );
`);
usersDb.exec(`
  CREATE TABLE IF NOT EXISTS quiz_retake_allows (
    quiz_id INTEGER NOT NULL,
    student_id INTEGER NOT NULL,
    granted_by INTEGER,
    granted_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (quiz_id, student_id)
  );
`);
try {
  usersDb.exec(`CREATE INDEX IF NOT EXISTS idx_quiz_questions_quiz ON quiz_questions(quiz_id)`);
  usersDb.exec(`CREATE INDEX IF NOT EXISTS idx_quiz_attempts_quiz ON quiz_attempts(quiz_id)`);
  usersDb.exec(`CREATE INDEX IF NOT EXISTS idx_quizzes_creator ON quizzes(creator_id)`);
} catch (e) {}

try {
  const qCols = usersDb.prepare(`PRAGMA table_info(quizzes)`).all().map(c => c.name);
  if (!qCols.includes('scope')) usersDb.exec(`ALTER TABLE quizzes ADD COLUMN scope TEXT DEFAULT 'staff'`);
  if (!qCols.includes('description')) usersDb.exec(`ALTER TABLE quizzes ADD COLUMN description TEXT DEFAULT ''`);
  if (!qCols.includes('source_file') && !qCols.includes('source_doc')) {
    try { usersDb.exec(`ALTER TABLE quizzes ADD COLUMN source_file TEXT DEFAULT ''`); } catch (e) {}
  }
} catch (e) {}

usersDb.exec(`
  CREATE TABLE IF NOT EXISTS staff_ratings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id INTEGER NOT NULL,
    student_id INTEGER NOT NULL,
    student_name TEXT,
    rating INTEGER NOT NULL CHECK(rating >= 1 AND rating <= 5),
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(staff_id, student_id)
  );
`);
try {
  usersDb.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_ratings_unique ON staff_ratings(staff_id, student_id)`);
} catch (e) {}


usersDb.exec(`
  CREATE TABLE IF NOT EXISTS msg_channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL DEFAULT 'staff',
    owner_id INTEGER,
    owner_name TEXT DEFAULT '',
    title TEXT NOT NULL,
    closed INTEGER DEFAULT 0,
    created_by INTEGER,
    created_by_role TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  );
`);

usersDb.exec(`
  CREATE TABLE IF NOT EXISTS msg_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id INTEGER NOT NULL,
    sender_id INTEGER,
    sender_name TEXT DEFAULT '',
    sender_role TEXT DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    attachment_url TEXT DEFAULT '',
    attachment_name TEXT DEFAULT '',
    attachment_type TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  );
`);
try {
  const msgCols = usersDb.prepare(`PRAGMA table_info(msg_messages)`).all().map(c => c.name);
  if (!msgCols.includes('attachment_url')) usersDb.exec(`ALTER TABLE msg_messages ADD COLUMN attachment_url TEXT DEFAULT ''`);
  if (!msgCols.includes('attachment_name')) usersDb.exec(`ALTER TABLE msg_messages ADD COLUMN attachment_name TEXT DEFAULT ''`);
  if (!msgCols.includes('attachment_type')) usersDb.exec(`ALTER TABLE msg_messages ADD COLUMN attachment_type TEXT DEFAULT ''`);
  if (!msgCols.includes('reply_to_id')) usersDb.exec(`ALTER TABLE msg_messages ADD COLUMN reply_to_id INTEGER DEFAULT NULL`);
  // Remove empty ghost rows that inflate message counts
  usersDb.exec(`
    DELETE FROM msg_messages
    WHERE (body IS NULL OR trim(body) = '')
      AND (attachment_url IS NULL OR trim(attachment_url) = '')
  `);
} catch (e) {}

usersDb.exec(`
  CREATE TABLE IF NOT EXISTS msg_channel_reads (
    user_key TEXT NOT NULL,
    channel_id INTEGER NOT NULL,
    last_read_id INTEGER DEFAULT 0,
    updated_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (user_key, channel_id)
  );
`);

// Temporary mute: user cannot post messages until muted_until
usersDb.exec(`
  CREATE TABLE IF NOT EXISTS msg_mutes (
    user_id INTEGER PRIMARY KEY,
    muted_until TEXT NOT NULL,
    reason TEXT DEFAULT '',
    muted_by INTEGER,
    muted_by_name TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  );
`);


// ===================== QUIZZES =====================
usersDb.exec(`
  CREATE TABLE IF NOT EXISTS quizzes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    subject TEXT DEFAULT 'General',
    created_by INTEGER,
    creator_role TEXT DEFAULT 'staff',
    creator_name TEXT DEFAULT '',
    enabled INTEGER DEFAULT 0,
    scope TEXT DEFAULT 'staff',
    source_doc TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );
`);
usersDb.exec(`
  CREATE TABLE IF NOT EXISTS quiz_questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    quiz_id INTEGER NOT NULL,
    qtype TEXT NOT NULL DEFAULT 'objective',
    prompt TEXT NOT NULL,
    options_json TEXT DEFAULT '[]',
    correct_answer TEXT DEFAULT '',
    points REAL DEFAULT 1,
    sort_order INTEGER DEFAULT 0
  );
`);
usersDb.exec(`
  CREATE TABLE IF NOT EXISTS quiz_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    quiz_id INTEGER NOT NULL,
    student_id INTEGER NOT NULL,
    score REAL DEFAULT 0,
    max_score REAL DEFAULT 0,
    percentage REAL DEFAULT 0,
    answers_json TEXT DEFAULT '{}',
    submitted_at TEXT DEFAULT (datetime('now')),
    UNIQUE(quiz_id, student_id)
  );
`);
usersDb.exec(`
  CREATE TABLE IF NOT EXISTS quiz_retakes (
    quiz_id INTEGER NOT NULL,
    student_id INTEGER NOT NULL,
    allowed_by INTEGER,
    allowed_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (quiz_id, student_id)
  );
`);

// ===================== JSON DOCUMENTS → Supabase (replaces disk JSON files) =====================
// Stores admins.json, posts.json, class-history.json, class-summaries.json,
// certificates.json, database.json (AI knowledge), etc.
usersDb.exec(`
  CREATE TABLE IF NOT EXISTS json_documents (
    key TEXT PRIMARY KEY,
    data TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT DEFAULT (datetime('now'))
  );
`);

// Live class rooms (host/join) — survives restarts; no class-history-only JSON
usersDb.exec(`
  CREATE TABLE IF NOT EXISTS live_classes (
    code TEXT PRIMARY KEY,
    host TEXT DEFAULT '',
    host_id TEXT DEFAULT '',
    title TEXT DEFAULT 'Olympiad Class',
    port INTEGER,
    created_at TEXT DEFAULT (datetime('now')),
    participants_json TEXT DEFAULT '[]',
    banned_json TEXT DEFAULT '[]',
    shared_file_json TEXT DEFAULT 'null',
    room_json TEXT DEFAULT '{}'
  );
`);

// ===================== AI CONVERSATIONS (Supabase / Postgres via usersDb) =====================
usersDb.exec(`
  CREATE TABLE IF NOT EXISTS ai_conversations (
    id TEXT PRIMARY KEY,
    visitor_id TEXT DEFAULT '',
    name TEXT DEFAULT '',
    email TEXT DEFAULT '',
    phone TEXT DEFAULT '',
    summary TEXT DEFAULT '',
    status TEXT DEFAULT 'ai',
    unread_moderator INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );
`);
usersDb.exec(`
  CREATE TABLE IF NOT EXISTS ai_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    text TEXT NOT NULL DEFAULT '',
    by_name TEXT DEFAULT '',
    at TEXT DEFAULT (datetime('now'))
  );
`);
try {
  usersDb.exec(`CREATE INDEX IF NOT EXISTS idx_ai_conv_visitor ON ai_conversations(visitor_id)`);
  usersDb.exec(`CREATE INDEX IF NOT EXISTS idx_ai_conv_status ON ai_conversations(status)`);
  usersDb.exec(`CREATE INDEX IF NOT EXISTS idx_ai_conv_updated ON ai_conversations(updated_at)`);
  usersDb.exec(`CREATE INDEX IF NOT EXISTS idx_ai_msg_conv ON ai_messages(conversation_id)`);
} catch (e) {}

function getActiveMsgMute(userId) {
  if (userId == null) return null;
  try {
    const row = usersDb.prepare(`SELECT * FROM msg_mutes WHERE user_id = ?`).get(Number(userId));
    if (!row || !row.muted_until) return null;
    const until = Date.parse(row.muted_until);
    if (!Number.isFinite(until) || until <= Date.now()) {
      usersDb.prepare(`DELETE FROM msg_mutes WHERE user_id = ?`).run(Number(userId));
      return null;
    }
    return row;
  } catch (e) {
    return null;
  }
}



// In-memory live class rooms: code -> { host, title, createdAt, sharedFile }

function resolveStaffDbId(decoded) {
  if (!decoded) return null;
  if (decoded.id && decoded.type !== 'admin') return Number(decoded.id);
  // admin-created staff may live in users table by username
  if (decoded.username) {
    const row = usersDb.prepare(
      `SELECT id, role FROM users WHERE lower(username) = lower(?) OR lower(email) = lower(?)`
    ).get(decoded.username, decoded.username);
    if (row && String(row.role).toLowerCase() === 'staff') return Number(row.id);
  }
  return null;
}

function isStaffLikeRole(decoded) {
  const role = String(decoded.role || '').toLowerCase();
  return role === 'staff' || role === 'staff_pending';
}

function isAdminLikeRole(decoded) {
  const role = String(decoded.role || '').toLowerCase();
  return role === 'super_admin' || role === 'admin' || role === 'moderator' || decoded.type === 'admin';
}

const liveClasses = new Map();

const resolveDataFile = (file) => {
  if (path.isAbsolute(file)) return file;
  return path.join(__dirname, file);
};

function jsonDocDefaults(key) {
  const k = String(key || '').toLowerCase();
  if (k.includes('post')) return { posts: [] };
  if (k.includes('class-history') || k.includes('class_history')) return { sessions: [] };
  if (k.includes('class-sum')) return { summaries: [] };
  if (k.includes('cert')) return { certificates: {} };
  if (k.includes('database') || k.includes('ai-knowledge')) return { behaviorals: '', behavior: null, knowledge: [] };
  if (k.includes('ai-conversation')) return { conversations: [] };
  return { admins: [] };
}

/**
 * All former on-disk JSON now lives in Supabase table `json_documents`.
 * On first read, migrates from disk file if present (then ignores disk writes).
 */
const readJson = (file) => {
  const key = path.basename(String(file || ''));
  try {
    const row = usersDb.prepare(`SELECT data FROM json_documents WHERE key = ?`).get(key);
    if (row && row.data != null && String(row.data).trim() !== '') {
      try {
        return JSON.parse(row.data);
      } catch (e) {
        /* fall through */
      }
    }
  } catch (e) {
    console.error('readJson db', key, e.message);
  }

  // One-time migrate from disk (fixes Contabo EACCES by never writing disk again)
  try {
    const diskPath = resolveDataFile(file);
    if (fs.existsSync(diskPath)) {
      const raw = fs.readFileSync(diskPath, 'utf8');
      const parsed = JSON.parse(raw);
      try {
        writeJson(file, parsed);
        try {
          fs.renameSync(diskPath, diskPath + '.migrated');
        } catch (e2) {}
        console.log('[db] Migrated ' + key + ' → Supabase json_documents');
      } catch (e3) {
        console.error('migrate write', key, e3.message);
      }
      return parsed;
    }
  } catch (e) {}

  return jsonDocDefaults(key);
};

const writeJson = (file, data) => {
  const key = path.basename(String(file || ''));
  const payload = JSON.stringify(data == null ? {} : data);
  try {
    usersDb.prepare(`
      INSERT INTO json_documents (key, data, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        data = excluded.data,
        updated_at = excluded.updated_at
    `).run(key, payload, new Date().toISOString());
  } catch (err) {
    console.error('writeJson failed for', key, err.message);
    throw err;
  }
};

/** Persist live/closed class sessions for admin monitoring (Supabase) */
function loadClassHistory() {
  try {
    const data = readJson('class-history.json');
    return Array.isArray(data.sessions) ? data.sessions : [];
  } catch (e) {
    return [];
  }
}
function saveClassHistory(sessions) {
  const trimmed = (sessions || []).slice(-500);
  writeJson('class-history.json', { sessions: trimmed });
}
function upsertClassHistory(entry) {
  const sessions = loadClassHistory();
  const idx = sessions.findIndex(s => String(s.code).toUpperCase() === String(entry.code).toUpperCase() && !s.endedAt);
  if (idx >= 0) {
    sessions[idx] = { ...sessions[idx], ...entry };
  } else {
    sessions.push(entry);
  }
  saveClassHistory(sessions);
}
function closeClassHistory(code) {
  const sessions = loadClassHistory();
  const upper = String(code).toUpperCase();
  let changed = false;
  sessions.forEach(s => {
    if (String(s.code).toUpperCase() === upper && !s.endedAt) {
      s.endedAt = new Date().toISOString();
      s.status = 'closed';
      changed = true;
    }
  });
  if (changed) saveClassHistory(sessions);
}

function roomToLiveRow(code, room) {
  return {
    code: String(code).toUpperCase(),
    host: room.host || '',
    host_id: room.hostId != null ? String(room.hostId) : '',
    title: room.title || 'Olympiad Class',
    port: room.port != null ? Number(room.port) : null,
    created_at: room.createdAt || new Date().toISOString(),
    participants_json: JSON.stringify(room.participants || []),
    banned_json: JSON.stringify(room.banned || []),
    shared_file_json: JSON.stringify(room.sharedFile == null ? null : room.sharedFile),
    room_json: JSON.stringify(room)
  };
}

function liveRowToRoom(row) {
  if (!row) return null;
  try {
    if (row.room_json) {
      const parsed = JSON.parse(row.room_json);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (e) {}
  let participants = [];
  let banned = [];
  let sharedFile = null;
  try { participants = JSON.parse(row.participants_json || '[]'); } catch (e) {}
  try { banned = JSON.parse(row.banned_json || '[]'); } catch (e) {}
  try { sharedFile = JSON.parse(row.shared_file_json || 'null'); } catch (e) {}
  return {
    host: row.host || 'Host',
    hostId: row.host_id || '',
    title: row.title || 'Olympiad Class',
    port: row.port != null ? Number(row.port) : null,
    createdAt: row.created_at,
    participants,
    banned,
    sharedFile
  };
}

function saveLiveClassToDb(code, room) {
  const r = roomToLiveRow(code, room);
  try {
    usersDb.prepare(`
      INSERT INTO live_classes (code, host, host_id, title, port, created_at, participants_json, banned_json, shared_file_json, room_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(code) DO UPDATE SET
        host = excluded.host,
        host_id = excluded.host_id,
        title = excluded.title,
        port = excluded.port,
        created_at = excluded.created_at,
        participants_json = excluded.participants_json,
        banned_json = excluded.banned_json,
        shared_file_json = excluded.shared_file_json,
        room_json = excluded.room_json
    `).run(
      r.code, r.host, r.host_id, r.title, r.port, r.created_at,
      r.participants_json, r.banned_json, r.shared_file_json, r.room_json
    );
  } catch (e) {
    console.error('saveLiveClassToDb', e.message);
  }
}

function deleteLiveClassFromDb(code) {
  try {
    usersDb.prepare(`DELETE FROM live_classes WHERE code = ?`).run(String(code).toUpperCase());
  } catch (e) {
    console.error('deleteLiveClassFromDb', e.message);
  }
}

function loadLiveClassesFromDb() {
  try {
    const rows = usersDb.prepare(`SELECT * FROM live_classes`).all() || [];
    for (const row of rows) {
      const code = String(row.code || '').toUpperCase();
      if (!code) continue;
      const room = liveRowToRoom(row);
      if (room) liveClasses.set(code, room);
    }
    if (rows.length) console.log('[db] Restored ' + rows.length + ' live class(es) from Supabase');
  } catch (e) {
    console.error('loadLiveClassesFromDb', e.message);
  }
}

try { loadLiveClassesFromDb(); } catch (e) {}

// Safe bcrypt compare — never throws on plain-text / malformed env hashes
async function safeBcryptCompare(plain, hashed) {
  if (!plain || !hashed) return false;
  const h = String(hashed).trim();
  // If env still has a plain password (not a bcrypt hash), compare directly
  if (!h.startsWith('$2a$') && !h.startsWith('$2b$') && !h.startsWith('$2y$')) {
    console.warn('WARNING: password is not a bcrypt hash — using plain compare. Hash it for production.');
    return plain === h;
  }
  try {
    return await bcrypt.compare(plain, h);
  } catch (e) {
    console.error('bcrypt.compare failed:', e.message);
    return false;
  }
}

const tickets = [];

app.post('/api/register', async (req, res) => {
  const { username, password, name, school, email, grade, phone, gender, dob } = req.body;

  if (!username || !password || !name) {
    return res.status(400).json({ msg: 'Username, password and name are required' });
  }
  if (password.length < 6) {
    return res.status(400).json({ msg: 'Password must be at least 6 characters' });
  }

  try {
    const exists = usersDb.prepare(`
      SELECT id FROM users WHERE username = ? OR email = ?
    `).get(username, email || username);

    if (exists) {
      return res.status(409).json({ msg: 'Username or email already taken' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const joined = new Date().toISOString().split('T')[0];
    const gradeVal = (grade || '').toString().trim();

    usersDb.prepare(`
      INSERT INTO users (username, email, password, name, school, role, grade, joined)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      username,
      email || username,
      hashedPassword,
      name,
      school || 'Not specified',
      'student',
      gradeVal,
      joined
    );

    return res.status(201).json({
      msg: 'Account created successfully! You can now login.',
      user: { name, username, role: 'student', grade: gradeVal, school: school || 'Not specified' }
    });
  } catch (err) {
    console.error('Register error:', err);
    return res.status(500).json({ msg: 'Server error' });
  }
});

app.post('/api/register-staff', multerImageAny, async (req, res) => {
  const name = (req.body.name || '').trim();
  const email = (req.body.email || '').trim();
  const phone = (req.body.phone || '').trim();
  const bio = (req.body.bio || '').trim();

  if (!name || !email || !phone) {
    return res.status(400).json({ msg: 'Name, email and phone are required' });
  }

  try {
    const exists = usersDb.prepare(`SELECT id FROM users WHERE email = ?`).get(email);
    if (exists) return res.status(409).json({ msg: 'Email already registered' });

    const joined = new Date().toISOString().split('T')[0];
    const defaultPassword = await bcrypt.hash('staff12345', 10);
    const imageUrl = req.file ? ('/uploads/' + encodeURIComponent(req.file.filename).replace(/%2F/gi, '')) : '';

    const info = usersDb.prepare(`
      INSERT INTO users (username, email, password, name, school, role, bio, image, joined)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(email, email, defaultPassword, name, phone, 'staff_pending', bio, imageUrl, joined);

    tickets.unshift({
      id: Date.now(),
      type: 'staff_application',
      title: 'New Staff Application',
      message: `${name} has submitted a staff application.`,
      name,
      email,
      phone,
      bio,
      image: imageUrl || null,
      staffId: info.lastInsertRowid,
      status: 'pending',
      time: new Date().toLocaleString()
    });

    return res.status(201).json({
      msg: 'Application submitted successfully. We will contact you.',
      staffId: info.lastInsertRowid,
      avatar: imageUrl || null
    });
  } catch (err) {
    console.error('Register staff error:', err);
    return res.status(500).json({ msg: 'Server error: ' + (err.message || 'unknown') });
  }
});

/** Accept image under field names: image | photo | avatar | file */
function multerImageAny(req, res, next) {
  const up = upload.fields([
    { name: 'image', maxCount: 1 },
    { name: 'photo', maxCount: 1 },
    { name: 'avatar', maxCount: 1 },
    { name: 'file', maxCount: 1 }
  ]);
  up(req, res, function (err) {
    if (err) {
      console.error('Multer error:', err.code || err.message, err);
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ msg: 'Image too large. Maximum size is 12 MB.' });
      }
      if (err instanceof multer.MulterError) {
        return res.status(400).json({ msg: 'Upload failed: ' + (err.message || err.code) });
      }
      return res.status(400).json({ msg: 'Upload failed: ' + (err.message || 'invalid file') });
    }
    const bags = req.files || {};
    const f =
      (bags.image && bags.image[0]) ||
      (bags.photo && bags.photo[0]) ||
      (bags.avatar && bags.avatar[0]) ||
      (bags.file && bags.file[0]) ||
      null;
    if (f) req.file = f;
    next();
  });
}

app.post('/api/login', async (req, res) => {
  const { username, password, type } = req.body;

  if (!username || !password) {
    return res.status(400).json({ msg: 'Username/email and password are required' });
  }

  // type is UI hint: "admin" | "student" | "staff"
  const loginHint = String(type || '').toLowerCase();
  const ident = String(username).trim();
  const identLower = ident.toLowerCase();

  try {
    // 1) Env super admins
    const superAdmins = [];
    let i = 1;
    while (process.env[`SUPER_ADMIN_${i}_USERNAME`]) {
      superAdmins.push({
        username: process.env[`SUPER_ADMIN_${i}_USERNAME`],
        email: process.env[`SUPER_ADMIN_${i}_EMAIL`],
        name: process.env[`SUPER_ADMIN_${i}_NAME`],
        password: process.env[`SUPER_ADMIN_${i}_PASSWORD`]
      });
      i++;
    }
    const superAdmin = superAdmins.find(a =>
      (a.username && String(a.username).toLowerCase() === identLower) ||
      (a.email && String(a.email).toLowerCase() === identLower)
    );
    if (superAdmin) {
      const match = await safeBcryptCompare(password, superAdmin.password);
      if (!match) return res.status(401).json({ msg: 'Invalid credentials' });
      const token = jwt.sign(
        { id: 1, username: superAdmin.username, role: 'super_admin', type: 'admin' },
        JWT_SECRET,
        { expiresIn: '7d' }
      );
      return res.json({
        token,
        user: {
          id: 1,
          name: superAdmin.name || 'Super Admin',
          username: superAdmin.username,
          role: 'super_admin',
          type: 'admin',
          avatar: '',
          image: '',
          joined: ''
        }
      });
    }

    // 2) Admin / Moderator from Create New Admin (admins.json)
    const data = readJson('admins.json');
    const adminAccount = (data.admins || []).find(u =>
      (u.username && String(u.username).toLowerCase() === identLower) ||
      (u.email && String(u.email).toLowerCase() === identLower)
    );
    if (adminAccount) {
      const match = await safeBcryptCompare(password, adminAccount.password);
      if (!match) return res.status(401).json({ msg: 'Invalid credentials' });
      const role = String(adminAccount.role || 'admin').toLowerCase();
      const token = jwt.sign(
        { id: adminAccount.id, username: adminAccount.username, role, type: 'admin' },
        JWT_SECRET,
        { expiresIn: '7d' }
      );
      const adminAvatar = adminAccount.image || adminAccount.img || adminAccount.avatar || '';
      return res.json({
        token,
        user: {
          id: adminAccount.id,
          name: adminAccount.name,
          username: adminAccount.username,
          email: adminAccount.email,
          role,
          type: 'admin',
          avatar: adminAvatar,
          image: adminAvatar,
          joined: adminAccount.createdAt ? String(adminAccount.createdAt).slice(0, 10) : ''
        }
      });
    }

    // 3) Staff (users table) — Login as Admin; frontend still routes to dashboard
    const staffAccount = usersDb.prepare(`
      SELECT * FROM users
      WHERE (lower(username) = lower(?) OR lower(email) = lower(?))
        AND lower(role) = 'staff'
    `).get(ident, ident);

    if (staffAccount && (loginHint === 'admin' || loginHint === 'staff' || !loginHint)) {
      const match = await safeBcryptCompare(password, staffAccount.password);
      if (!match) return res.status(401).json({ msg: 'Invalid credentials' });
      if (staffAccount.is_disabled) return res.status(403).json({ msg: 'This account has been disabled by your lead staff member.' });
      const token = jwt.sign(
        { id: staffAccount.id, username: staffAccount.username, role: 'staff', type: 'staff' },
        JWT_SECRET,
        { expiresIn: '7d' }
      );
      const staffAvatar = staffAccount.image || '';
      return res.json({
        token,
        user: {
          id: staffAccount.id,
          name: staffAccount.name,
          username: staffAccount.username,
          email: staffAccount.email,
          role: 'staff',
          type: 'staff',
          school: staffAccount.school,
          avatar: staffAvatar,
          image: staffAvatar,
          joined: staffAccount.joined || '',
          bio: staffAccount.bio || '',
          isCoStaff: !!staffAccount.is_costaff,
          parentStaffId: staffAccount.parent_staff_id || null
        }
      });
    }

    // Admin button: do not accept pure students
    if (loginHint === 'admin') {
      return res.status(401).json({
        msg: 'Invalid credentials. Staff use Admin login; students use Student login.'
      });
    }

    // 4) Students (+ pending) on Student login
    const account = usersDb.prepare(`
      SELECT * FROM users
      WHERE (lower(username) = lower(?) OR lower(email) = lower(?))
        AND lower(role) IN ('student', 'staff_pending')
    `).get(ident, ident);

    if (!account) {
      return res.status(401).json({ msg: 'Invalid credentials' });
    }

    const match = await safeBcryptCompare(password, account.password);
    if (!match) return res.status(401).json({ msg: 'Invalid credentials' });

    const token = jwt.sign(
      { id: account.id, username: account.username, role: account.role, type: 'student' },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    const studentAvatar = account.image || '';
    return res.json({
      token,
      user: {
        id: account.id,
        name: account.name,
        username: account.username,
        email: account.email,
        role: account.role,
        type: 'student',
        school: account.school,
        grade: account.grade,
        avatar: studentAvatar,
        image: studentAvatar,
        joined: account.joined || ''
      }
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ msg: 'Server error during login', detail: String(err.message || err) });
  }
});

/** Current user profile (includes avatar) — keeps ID card / sidebar in sync after login or photo updates */
app.get('/api/me', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'No token provided' });

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const role = String(decoded.role || '').toLowerCase();
    const username = decoded.username;

    // Super admin from env
    if (role === 'super_admin') {
      return res.json({
        id: decoded.id || 1,
        name: process.env.SUPER_ADMIN_NAME || 'Super Admin',
        username: username || process.env.SUPER_ADMIN_USERNAME || '',
        email: process.env.SUPER_ADMIN_EMAIL || '',
        role: 'super_admin',
        type: 'admin',
        avatar: '',
        image: '',
        joined: ''
      });
    }

    // Admin / moderator from admins.json
    if (role === 'admin' || role === 'moderator' || decoded.type === 'admin') {
      const data = readJson('admins.json');
      const adminAccount = (data.admins || []).find(u =>
        (u.id != null && String(u.id) === String(decoded.id)) ||
        (u.username && String(u.username).toLowerCase() === String(username || '').toLowerCase())
      );
      if (adminAccount) {
        const adminAvatar = adminAccount.image || adminAccount.img || adminAccount.avatar || '';
        return res.json({
          id: adminAccount.id,
          name: adminAccount.name,
          username: adminAccount.username,
          email: adminAccount.email,
          role: String(adminAccount.role || role).toLowerCase(),
          type: 'admin',
          avatar: adminAvatar,
          image: adminAvatar,
          joined: adminAccount.createdAt ? String(adminAccount.createdAt).slice(0, 10) : ''
        });
      }
      // Fall through: may still be a users-table staff account that logged in with type admin
    }

    // Staff / student from users table
    let row = null;
    if (decoded.id != null) {
      row = usersDb.prepare(`
        SELECT id, username, email, name, school, role, bio, image, joined, grade, phone
        FROM users WHERE id = ?
      `).get(decoded.id);
    }
    if (!row && username) {
      row = usersDb.prepare(`
        SELECT id, username, email, name, school, role, bio, image, joined, grade, phone
        FROM users WHERE lower(username) = lower(?) OR lower(email) = lower(?)
      `).get(username, username);
    }
    if (!row) {
      return res.status(404).json({ msg: 'User profile not found' });
    }

    const avatar = row.image || '';
    return res.json({
      id: row.id,
      name: row.name,
      username: row.username,
      email: row.email,
      role: row.role,
      type: String(row.role).toLowerCase() === 'staff' ? 'staff' : (decoded.type || 'student'),
      school: row.school,
      grade: row.grade || '',
      phone: row.phone || '',
      bio: row.bio || '',
      avatar,
      image: avatar,
      joined: row.joined || ''
    });
  } catch (err) {
    console.error('/api/me error:', err);
    return res.status(401).json({ msg: 'Invalid or expired token' });
  }
});

app.get('/api/admins', (req, res) => {
  try {
    const superAdmin = process.env.SUPER_ADMIN_USERNAME ? {
      id: 1,
      name: process.env.SUPER_ADMIN_NAME || 'Super Admin',
      email: process.env.SUPER_ADMIN_EMAIL || '',
      username: process.env.SUPER_ADMIN_USERNAME,
      role: 'super_admin',
      diamond: true,
      img: process.env.SUPER_ADMIN_IMG || null
    } : null;

    let otherAdmins = [];
    try {
      const data = readJson('admins.json');
      otherAdmins = (data.admins || []).map(a => ({
        id: a.id,
        username: a.username,
        email: a.email,
        name: a.name,
        role: a.role || 'admin',
        source: 'admins.json',
        img: a.image || a.img || a.avatar || null,
        avatar: a.image || a.img || a.avatar || null
      }));
    } catch (e) {}

    // Approved staff from users DB (created via Staff option or approved applications)
    try {
      const staffRows = usersDb.prepare(`
        SELECT id, username, email, name, role, joined, image
        FROM users WHERE role = 'staff' ORDER BY name ASC
      `).all();
      for (const s of staffRows) {
        otherAdmins.push({
          id: s.id,
          username: s.username,
          email: s.email,
          name: s.name,
          role: 'staff',
          source: 'users',
          joined: s.joined,
          img: s.image || null,
          avatar: s.image || null
        });
      }
    } catch (e) {}

    return res.json({
      superAdmin,
      admins: otherAdmins
    });
  } catch (err) {
    console.error('Admins error:', err);
    return res.status(500).json({ msg: 'Failed to load admin list' });
  }
});

app.post('/api/admins', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'No token provided' });

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    // Only env super_admins (and admin type tokens) may create accounts here
    if (decoded.type !== 'admin' && decoded.role !== 'super_admin') {
      return res.status(403).json({ msg: 'Only super administrators can create accounts here' });
    }

    const { username, email, password, name, role = 'admin' } = req.body;
    const allowedRoles = ['admin', 'moderator', 'staff'];
    const roleNorm = String(role || 'admin').toLowerCase();
    if (!allowedRoles.includes(roleNorm)) {
      return res.status(400).json({ msg: 'Role must be admin, moderator, or staff' });
    }

    if (!username || !email || !password || !name) {
      return res.status(400).json({ msg: 'Username, email, password and name are required' });
    }
    if (password.length < 6) {
      return res.status(400).json({ msg: 'Password must be at least 6 characters' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    // Staff → users table as approved staff (dashboard Host Class)
    if (roleNorm === 'staff') {
      const existsUser = usersDb.prepare(
        `SELECT id, role FROM users WHERE username = ? OR email = ?`
      ).get(username, email);
      if (existsUser) {
        if (existsUser.role === 'staff') {
          return res.status(409).json({ msg: 'This staff account already exists' });
        }
        // Promote pending/student to approved staff and set password
        usersDb.prepare(`
          UPDATE users SET role = 'staff', password = ?, name = COALESCE(?, name), email = COALESCE(?, email)
          WHERE id = ?
        `).run(hashedPassword, name, email, existsUser.id);
        return res.status(200).json({
          msg: 'User promoted to approved Staff',
          admin: { id: existsUser.id, username, email, name, role: 'staff' }
        });
      }

      const joined = new Date().toISOString().split('T')[0];
      const info = usersDb.prepare(`
        INSERT INTO users (username, email, password, name, school, role, bio, image, joined)
        VALUES (?, ?, ?, ?, ?, 'staff', '', '', ?)
      `).run(username, email, hashedPassword, name, 'Staff', joined);

      return res.status(201).json({
        msg: 'Staff account created successfully',
        admin: { id: info.lastInsertRowid, username, email, name, role: 'staff' }
      });
    }

    // Admin / Moderator → admins.json
    const data = readJson('admins.json');
    const exists = (data.admins || []).find(a => a.username === username || a.email === email);
    if (exists) {
      return res.status(409).json({ msg: 'Username or email already exists among admins' });
    }

    // Also block collision with users table
    const userCollision = usersDb.prepare(
      `SELECT id FROM users WHERE username = ? OR email = ?`
    ).get(username, email);
    if (userCollision) {
      return res.status(409).json({ msg: 'Username or email already used by a student/staff account' });
    }

    const newAdmin = {
      id: Date.now(),
      username,
      email,
      password: hashedPassword,
      name,
      role: roleNorm,
      createdAt: new Date().toISOString()
    };

    data.admins = data.admins || [];
    data.admins.push(newAdmin);
    writeJson('admins.json', data);

    return res.status(201).json({
      msg: roleNorm === 'moderator' ? 'Moderator created successfully' : 'Admin created successfully',
      admin: { id: newAdmin.id, username, email, name, role: roleNorm }
    });
  } catch (err) {
    console.error('Create admin error:', err);
    return res.status(500).json({ msg: 'Server error: ' + (err.message || 'unknown') });
  }
});

app.get('/api/posts', (req, res) => {
  const data = readJson('posts.json');
  return res.json((data.posts || []).slice().reverse());
});

app.post('/api/posts', upload.single('image'), async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'No token provided' });

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.type !== 'admin') return res.status(403).json({ msg: 'Only admins can create posts' });

    const { title, excerpt, content } = req.body;
    const image = req.file ? `/uploads/${req.file.filename}` : null;

    const postsData = readJson('posts.json');
    postsData.posts = postsData.posts || [];

    const newPost = {
      id: Date.now(),
      title,
      excerpt,
      content,
      image,
      author: decoded.username,
      date: new Date().toISOString().split('T')[0]
    };

    postsData.posts.push(newPost);
    writeJson('posts.json', postsData);

    return res.json({ msg: 'Post published successfully', post: newPost });
  } catch (err) {
    console.error('Post create error:', err);
    return res.status(401).json({ msg: 'Invalid or expired token' });
  }
});

app.put('/api/posts/:id', upload.single('image'), (req, res) => {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;

  if (!token) return res.status(401).json({ msg: 'No token provided' });

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.type !== 'admin') {
      return res.status(403).json({ msg: 'Only admins can edit posts' });
    }

    const { title, excerpt, content } = req.body;
    if (!title || !excerpt || !content) {
      return res.status(400).json({ msg: 'Title, excerpt and content are required' });
    }

    const data = readJson('posts.json');
    data.posts = data.posts || [];
    const index = data.posts.findIndex(p => String(p.id) === String(req.params.id));

    if (index === -1) return res.status(404).json({ msg: 'Post not found' });

    data.posts[index] = {
      ...data.posts[index],
      title,
      excerpt,
      content,
      image: req.file ? `/uploads/${req.file.filename}` : data.posts[index].image,
      editedAt: new Date().toISOString()
    };

    writeJson('posts.json', data);

    return res.json({ msg: 'Post updated successfully', post: data.posts[index] });
  } catch (err) {
    console.error('JWT error:', err.message);
    return res.status(401).json({ msg: 'Invalid or expired token' });
  }
});

app.delete('/api/posts/:id', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'No token provided' });

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.type !== 'admin') return res.status(403).json({ msg: 'Admins only' });

    const data = readJson('posts.json');
    data.posts = (data.posts || []).filter(p => String(p.id) !== String(req.params.id));
    writeJson('posts.json', data);

    return res.json({ msg: 'Post deleted successfully' });
  } catch (err) {
    console.error('Delete post error:', err);
    return res.status(401).json({ msg: 'Invalid token' });
  }
});

app.get('/api/users', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'No token provided' });

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.type !== 'admin') return res.status(403).json({ msg: 'Only admins can view users' });

    const users = usersDb.prepare(`
      SELECT id, username, email, name, school, role, bio, image as avatar, joined
      FROM users
    `).all();

    return res.json(users);
  } catch (err) {
    console.error('Get users error:', err);
    return res.status(401).json({ msg: 'Invalid or expired token' });
  }
});

/** A staff member's scope = their own id + the ids of every co-staff under them (co-staff's students count as theirs too) */
function staffScopeIds(staffId) {
  const sid = Number(staffId);
  if (!sid) return [];
  let co = [];
  try { co = usersDb.prepare(`SELECT id FROM users WHERE parent_staff_id = ?`).all(sid).map(r => Number(r.id)); } catch (e) {}
  return [sid, ...co];
}
function qMarks(n) { return Array(n).fill('?').join(','); }
function isCoStaffUser(staffDbId) {
  try { const r = usersDb.prepare(`SELECT is_costaff FROM users WHERE id = ?`).get(Number(staffDbId)); return !!(r && r.is_costaff); } catch (e) { return false; }
}

/** Student IDs visible for a given staff (added + followers, including their co-staff's students) */
function studentIdsForStaff(staffId) {
  const scope = staffScopeIds(staffId);
  if (!scope.length) return [];
  const ph = qMarks(scope.length);
  const owned = usersDb.prepare(`
    SELECT id FROM users WHERE lower(role) = 'student' AND owner_staff_id IN (${ph})
  `).all(...scope).map(r => r.id);
  const followed = usersDb.prepare(`
    SELECT student_id AS id FROM staff_follows WHERE staff_id IN (${ph})
  `).all(...scope).map(r => r.id);
  return [...new Set([...owned, ...followed])];
}

app.get('/api/public-directory', (req, res) => {
  try {
    let viewer = null;
    const token = req.headers.authorization?.split(' ')[1];
    if (token) {
      try { viewer = jwt.verify(token, JWT_SECRET); } catch (e) {}
    }

    // ALL staff (create-admin + approved applications) — same role filter
    const staffRows = usersDb.prepare(`
      SELECT id, username, email, name, school, role, bio, image as avatar, joined, grade, phone, subjects
      FROM users WHERE lower(role) = 'staff' ORDER BY name COLLATE NOCASE
    `).all();

    // Which staff the viewing student follows + follower counts per staff
    let followedStaffIds = new Set();
    const followerCountMap = {};
    try {
      ensureStaffFollowsTable();
      usersDb.prepare(`SELECT staff_id, COUNT(*) AS c FROM staff_follows GROUP BY staff_id`)
        .all()
        .forEach(r => { followerCountMap[Number(r.staff_id)] = Number(r.c) || 0; });
      if (viewer && String(viewer.role || '').toLowerCase() === 'student' && viewer.id) {
        usersDb.prepare(`SELECT staff_id FROM staff_follows WHERE student_id = ?`)
          .all(viewer.id)
          .forEach(r => followedStaffIds.add(Number(r.staff_id)));
      }
    } catch (e) {}

    let studentSql = `
      SELECT id, username, email, name, school, role, bio, image as avatar, joined, grade, phone, owner_staff_id
      FROM users WHERE lower(role) = 'student'`;
    const params = [];

    const viewerRole = viewer ? String(viewer.role || '').toLowerCase() : '';
    const isStudentViewer = viewerRole === 'student';
    const isStaffOnly = viewer && isStaffLikeRole(viewer) && !isAdminLikeRole(viewer);

    if (isStaffOnly) {
      // Staff: students they added OR students who follow them
      const sid = resolveStaffDbId(viewer);
      if (sid) {
        const sc = staffScopeIds(sid), ph = qMarks(sc.length);
        studentSql += ` AND (
          owner_staff_id IN (${ph})
          OR id IN (SELECT student_id FROM staff_follows WHERE staff_id IN (${ph}))
        )`;
        params.push(...sc, ...sc);
      } else {
        studentSql += ` AND 0`;
      }
    } else if (isStudentViewer) {
      // Students: only peers under their own staff OR under staff they follow
      const meId = viewer.id;
      const me = usersDb.prepare(`SELECT owner_staff_id FROM users WHERE id = ?`).get(meId);
      const myOwner = me && me.owner_staff_id ? Number(me.owner_staff_id) : null;
      const followedStaff = usersDb.prepare(`
        SELECT staff_id FROM staff_follows WHERE student_id = ?
      `).all(meId).map(r => Number(r.staff_id));
      const staffScope = [...new Set([myOwner, ...followedStaff].filter(Boolean))];
      if (staffScope.length) {
        const placeholders = staffScope.map(() => '?').join(',');
        studentSql += ` AND (
          owner_staff_id IN (${placeholders})
          OR id IN (SELECT student_id FROM staff_follows WHERE staff_id IN (${placeholders}))
          OR id = ?
        )`;
        params.push(...staffScope, ...staffScope, meId);
      } else {
        // No staff link yet — only themselves
        studentSql += ` AND id = ?`;
        params.push(meId);
      }
    }
    // Admin / moderator / no token: all students (existing behaviour for admin)
    studentSql += ` ORDER BY name`;
    const studentRows = usersDb.prepare(studentSql).all(...params);

    // Attach STANDARD ratings on the server so every staff uses identical formula
    function parseSubjects(raw) {
      if (!raw) return [];
      if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
      try {
        const j = JSON.parse(raw);
        if (Array.isArray(j)) return j.map(String).filter(Boolean);
      } catch (e) {}
      return String(raw).split(/[,;|]/).map(s => s.trim()).filter(Boolean);
    }

    const staff = staffRows.map(u => {
      const stats = (typeof computeStaffRating === 'function')
        ? computeStaffRating(u.id)
        : { avg: 0, total: 0, points: 0, stars: 0, sum: 0 };
      return {
        id: u.id,
        name: u.name,
        username: u.username,
        email: u.email,
        role: 'staff',
        school: u.school,
        department: u.school,
        bio: u.bio,
        avatar: u.avatar,
        joined: u.joined,
        type: 'staff',
        subjects: parseSubjects(u.subjects),
        following: followedStaffIds.has(Number(u.id)),
        followerCount: followerCountMap[Number(u.id)] || 0,
        ratingAvg: stats.avg,
        ratingTotal: stats.total,
        ratingSum: stats.sum,
        ratingPoints: stats.points,
        ratingStars: stats.stars,
        pointsToNext: stats.pointsToNext,
        ratingMethod: stats.method || 'cumulative_points'
      };
    });
    const students = studentRows.map(u => ({
      id: u.id,
      name: u.name,
      username: u.username,
      email: u.email,
      role: u.role,
      school: u.school,
      grade: u.grade || '',
      phone: u.phone || '',
      avatar: u.avatar,
      joined: u.joined,
      owner_staff_id: u.owner_staff_id,
      type: 'student'
    }));
    return res.json({ staff, students });
  } catch (err) {
    console.error('public-directory', err);
    return res.status(500).json({ msg: 'Failed to load directory' });
  }
});


// ---- Staff follow (students) ----
app.get('/api/staff/:id/follow-status', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const staffId = parseInt(req.params.id, 10);
    if (!staffId) return res.status(400).json({ msg: 'Invalid staff' });
    const role = String(decoded.role || '').toLowerCase();
    if (role !== 'student') {
      return res.json({ following: false, canFollow: false });
    }
    const row = usersDb.prepare(`
      SELECT id FROM staff_follows WHERE student_id = ? AND staff_id = ?
    `).get(decoded.id, staffId);
    return res.json({ following: !!row, canFollow: true });
  } catch (e) {
    return res.status(401).json({ msg: 'Invalid token' });
  }
});

app.post('/api/staff/:id/follow', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (String(decoded.role || '').toLowerCase() !== 'student') {
      return res.status(403).json({ msg: 'Only students can follow staff' });
    }
    const staffId = parseInt(req.params.id, 10);
    const staff = usersDb.prepare(`
      SELECT id, name FROM users WHERE id = ? AND lower(role) = 'staff'
    `).get(staffId);
    if (!staff) return res.status(404).json({ msg: 'Staff not found' });
    usersDb.prepare(`
      INSERT OR IGNORE INTO staff_follows (student_id, staff_id, created_at)
      VALUES (?, ?, datetime('now'))
    `).run(decoded.id, staffId);
    return res.json({ msg: 'Following ' + (staff.name || 'staff'), following: true, staffId });
  } catch (e) {
    console.error('follow', e);
    return res.status(500).json({ msg: 'Could not follow' });
  }
});

app.delete('/api/staff/:id/follow', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (String(decoded.role || '').toLowerCase() !== 'student') {
      return res.status(403).json({ msg: 'Only students can unfollow staff' });
    }
    const staffId = parseInt(req.params.id, 10);
    usersDb.prepare(`
      DELETE FROM staff_follows WHERE student_id = ? AND staff_id = ?
    `).run(decoded.id, staffId);
    return res.json({ msg: 'Unfollowed', following: false, staffId });
  } catch (e) {
    return res.status(500).json({ msg: 'Could not unfollow' });
  }
});

function ensureStaffFollowsTable() {
  try {
    usersDb.exec(`
      CREATE TABLE IF NOT EXISTS staff_follows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        student_id INTEGER NOT NULL,
        staff_id INTEGER NOT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        UNIQUE(student_id, staff_id)
      );
    `);
  } catch (e) {}
}

/** Shared: list students linked to a user id (owner_staff_id or follow) */
function listStudentsForMember(memberId) {
  ensureStaffFollowsTable();
  const id = Number(memberId);
  if (!id) return { member: null, students: [] };

  const member = usersDb.prepare(`
    SELECT id, name, username, role, image as avatar FROM users WHERE id = ?
  `).get(id);

  let students = [];
  try {
    students = usersDb.prepare(`
      SELECT u.id, u.name, u.username, u.email, u.grade, u.school,
             u.image as avatar, u.owner_staff_id,
             CASE WHEN u.owner_staff_id = ? THEN 'added' WHEN u.owner_staff_id IN (${qMarks(staffScopeIds(id).length)}) THEN 'costaff' ELSE 'follower' END AS link
      FROM users u
      WHERE lower(u.role) = 'student'
        AND (
          u.owner_staff_id IN (${qMarks(staffScopeIds(id).length)})
          OR u.id IN (SELECT student_id FROM staff_follows WHERE staff_id IN (${qMarks(staffScopeIds(id).length)}))
        )
      ORDER BY lower(u.name)
    `).all(id, ...staffScopeIds(id), ...staffScopeIds(id), ...staffScopeIds(id));
  } catch (sqlErr) {
    // Fallback without follows table if something is wrong
    console.error('listStudentsForMember sql', sqlErr);
    students = usersDb.prepare(`
      SELECT u.id, u.name, u.username, u.email, u.grade, u.school,
             u.image as avatar, u.owner_staff_id, 'added' AS link
      FROM users u
      WHERE lower(u.role) = 'student' AND u.owner_staff_id = ?
      ORDER BY lower(u.name)
    `).all(id);
  }

  return {
    member: member || { id, name: 'Member', username: '', role: '' },
    students
  };
}

function requireAdminOrSelfStaff(req, res, targetId) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) {
    res.status(401).json({ msg: 'Login required' });
    return null;
  }
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const isAdmin =
      isAdminLikeRole(decoded) ||
      decoded.type === 'admin' ||
      ['super_admin', 'admin', 'moderator'].includes(String(decoded.role || '').toLowerCase());
    const selfStaff = resolveStaffDbId(decoded);
    if (!isAdmin && Number(selfStaff) !== Number(targetId) && Number(decoded.id) !== Number(targetId)) {
      res.status(403).json({ msg: 'Not allowed to view this list' });
      return null;
    }
    return decoded;
  } catch (e) {
    res.status(401).json({ msg: 'Invalid or expired token' });
    return null;
  }
}

/** Students belonging to a staff (owner + followers) — admin/moderator or that staff */
app.get('/api/staff/:id/students', (req, res) => {
  try {
    const staffId = parseInt(req.params.id, 10);
    if (!Number.isFinite(staffId)) {
      return res.status(400).json({ msg: 'Invalid staff id' });
    }
    // Avoid clash with /api/staff/students (literal path)
    if (String(req.params.id).toLowerCase() === 'students') {
      return res.status(404).json({ msg: 'Not found' });
    }
    if (!requireAdminOrSelfStaff(req, res, staffId)) return;

    const { member, students } = listStudentsForMember(staffId);
    return res.json({
      staff: { id: member.id, name: member.name, username: member.username, role: member.role },
      count: students.length,
      students
    });
  } catch (e) {
    console.error('staff students', e);
    return res.status(500).json({ msg: 'Failed to load students: ' + (e.message || 'server error') });
  }
});

/** Alias used by admin Manage Users (same payload) */
app.get('/api/users/:id/students', (req, res) => {
  try {
    const memberId = parseInt(req.params.id, 10);
    if (!Number.isFinite(memberId)) {
      return res.status(400).json({ msg: 'Invalid user id' });
    }
    if (!requireAdminOrSelfStaff(req, res, memberId)) return;

    const { member, students } = listStudentsForMember(memberId);
    return res.json({
      staff: { id: member.id, name: member.name, username: member.username, role: member.role },
      count: students.length,
      students
    });
  } catch (e) {
    console.error('users students', e);
    return res.status(500).json({ msg: 'Failed to load students: ' + (e.message || 'server error') });
  }
});

app.delete('/api/users/:id', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'No token provided' });

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.type !== 'admin') return res.status(403).json({ msg: 'Only admins can delete users' });

    const info = usersDb.prepare(`DELETE FROM users WHERE id = ?`).run(req.params.id);

    if (info.changes === 0) {
      return res.status(404).json({ msg: 'User not found' });
    }

    return res.json({ msg: 'User deleted successfully' });
  } catch (err) {
    console.error('Delete user error:', err);
    return res.status(401).json({ msg: 'Invalid or expired token' });
  }
});


/** Admin/moderator (or self): set profile picture for staff, admin, moderator, student */
app.post('/api/users/:id/avatar', multerImageAny, (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'No token provided' });

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const role = String(decoded.role || '').toLowerCase();
    const isElevated =
      role === 'super_admin' ||
      role === 'admin' ||
      role === 'moderator' ||
      decoded.type === 'admin';

    if (!req.file) {
      return res.status(400).json({ msg: 'Please select an image file (field: image, photo, or avatar)' });
    }

    const userId = parseInt(req.params.id, 10);
    if (!userId || isNaN(userId)) {
      return res.status(400).json({ msg: 'Invalid user id' });
    }

    // Self-upload allowed; elevated roles can set anyone
    const selfId = Number(decoded.id || decoded.userId || 0);
    if (!isElevated && selfId !== userId) {
      return res.status(403).json({ msg: 'You can only update your own profile picture' });
    }

    const mime = String(req.file.mimetype || '').toLowerCase();
    const fname = String(req.file.originalname || '').toLowerCase();
    if (!mime.startsWith('image/') && !/\.(jpe?g|png|gif|webp|bmp)$/i.test(fname)) {
      return res.status(400).json({ msg: 'File must be an image (JPG, PNG, GIF, or WebP)' });
    }

    const imageUrl = '/uploads/' + req.file.filename;

    // Prefer users table (staff / students)
    const existing = usersDb.prepare(`SELECT id, image FROM users WHERE id = ?`).get(userId);
    if (existing) {
      usersDb.prepare(`UPDATE users SET image = ? WHERE id = ?`).run(imageUrl, userId);
      return res.json({
        msg: 'Profile picture updated',
        avatar: imageUrl,
        image: imageUrl,
        id: userId
      });
    }

    // Admins / moderators live in admins.json — store image there too
    const data = readJson('admins.json');
    const idx = (data.admins || []).findIndex(a => String(a.id) === String(userId));
    if (idx >= 0) {
      data.admins[idx].image = imageUrl;
      data.admins[idx].avatar = imageUrl;
      data.admins[idx].img = imageUrl;
      writeJson('admins.json', data);
      return res.json({
        msg: 'Profile picture updated',
        avatar: imageUrl,
        image: imageUrl,
        id: userId
      });
    }

    return res.status(404).json({ msg: 'User not found' });
  } catch (err) {
    console.error('Avatar upload error:', err);
    if (err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError') {
      return res.status(401).json({ msg: 'Invalid or expired token' });
    }
    return res.status(500).json({ msg: 'Server error: ' + (err.message || 'upload failed') });
  }
});

/** Convenience: current user updates own avatar */
app.post('/api/me/avatar', multerImageAny, (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'No token provided' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const userId = parseInt(decoded.id || decoded.userId, 10);
    if (!userId) return res.status(400).json({ msg: 'Account id missing from token' });
    if (!req.file) return res.status(400).json({ msg: 'Please select an image file' });
    const mime = String(req.file.mimetype || '').toLowerCase();
    if (!mime.startsWith('image/')) {
      return res.status(400).json({ msg: 'File must be an image' });
    }
    const imageUrl = '/uploads/' + req.file.filename;
    const existing = usersDb.prepare(`SELECT id FROM users WHERE id = ?`).get(userId);
    if (existing) {
      usersDb.prepare(`UPDATE users SET image = ? WHERE id = ?`).run(imageUrl, userId);
      return res.json({ msg: 'Profile picture updated', avatar: imageUrl, image: imageUrl, id: userId });
    }
    const data = readJson('admins.json');
    const idx = (data.admins || []).findIndex(a => String(a.id) === String(userId));
    if (idx >= 0) {
      data.admins[idx].image = imageUrl;
      data.admins[idx].avatar = imageUrl;
      data.admins[idx].img = imageUrl;
      writeJson('admins.json', data);
      return res.json({ msg: 'Profile picture updated', avatar: imageUrl, image: imageUrl, id: userId });
    }
    return res.status(404).json({ msg: 'User not found' });
  } catch (err) {
    console.error('Me avatar error:', err);
    if (err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError') {
      return res.status(401).json({ msg: 'Invalid or expired token' });
    }
    return res.status(500).json({ msg: 'Server error: ' + (err.message || 'upload failed') });
  }
});

app.get('/api/dashboard-stats', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'No token' });

  try {
    jwt.verify(token, JWT_SECRET);

    const totalUsers = usersDb.prepare(`SELECT COUNT(*) as count FROM users`).get().count;
    const pendingStaff = usersDb.prepare(
      `SELECT COUNT(*) as count FROM users WHERE role = 'staff_pending'`
    ).get().count;
    // Staff / admin / moderator / super_admin accounts for the Admins card
    const totalAdmins = usersDb.prepare(
      `SELECT COUNT(*) as count FROM users WHERE lower(role) IN ('super_admin','admin','moderator','staff')`
    ).get().count;
    const totalPosts = (readJson('posts.json').posts || []).length;
    const openTickets = Array.isArray(tickets)
      ? tickets.filter(t => String(t.status || 'pending').toLowerCase() !== 'resolved').length
      : 0;

    return res.json({
      users: totalUsers,
      pendingUsers: pendingStaff,
      admins: totalAdmins,
      posts: totalPosts,
      tickets: tickets.length,
      openTickets: openTickets
    });
  } catch (err) {
    console.error('Dashboard stats error:', err);
    return res.status(401).json({ msg: 'Invalid token' });
  }
});

/** Build date buckets for platform activity chart */
function buildActivityBuckets(period, fromStr, toStr) {
  const now = new Date();
  now.setHours(23, 59, 59, 999);
  let start = new Date(now);
  let end = new Date(now);
  let grain = 'day'; // day | week | month

  const p = String(period || 'week').toLowerCase();
  if (p === 'custom' && fromStr && toStr) {
    start = new Date(fromStr);
    end = new Date(toStr);
    start.setHours(0, 0, 0, 0);
    end.setHours(23, 59, 59, 999);
    const days = Math.max(1, Math.ceil((end - start) / 86400000));
    if (days > 120) grain = 'month';
    else if (days > 45) grain = 'week';
    else grain = 'day';
  } else if (p === 'month') {
    start.setDate(start.getDate() - 29);
    grain = 'day';
  } else if (p === '3months' || p === '3m') {
    start.setMonth(start.getMonth() - 3);
    grain = 'week';
  } else if (p === '6months' || p === '6m') {
    start.setMonth(start.getMonth() - 6);
    grain = 'week';
  } else if (p === 'year' || p === 'yearly') {
    start.setFullYear(start.getFullYear() - 1);
    grain = 'month';
  } else {
    // week (default)
    start.setDate(start.getDate() - 6);
    grain = 'day';
  }
  start.setHours(0, 0, 0, 0);

  const buckets = [];
  const cursor = new Date(start);
  while (cursor <= end) {
    const bStart = new Date(cursor);
    let bEnd = new Date(cursor);
    let label = '';
    if (grain === 'day') {
      bEnd.setHours(23, 59, 59, 999);
      label = bStart.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      cursor.setDate(cursor.getDate() + 1);
    } else if (grain === 'week') {
      bEnd.setDate(bEnd.getDate() + 6);
      bEnd.setHours(23, 59, 59, 999);
      if (bEnd > end) bEnd = new Date(end);
      label = bStart.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      cursor.setDate(cursor.getDate() + 7);
    } else {
      bEnd = new Date(bStart.getFullYear(), bStart.getMonth() + 1, 0, 23, 59, 59, 999);
      if (bEnd > end) bEnd = new Date(end);
      label = bStart.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
      cursor.setMonth(cursor.getMonth() + 1);
      cursor.setDate(1);
    }
    buckets.push({
      label,
      start: bStart.toISOString().slice(0, 10),
      end: bEnd.toISOString().slice(0, 10)
    });
    if (buckets.length > 400) break;
  }
  return { buckets, grain, start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
}

app.get('/api/dashboard-activity', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'No token' });
  try {
    jwt.verify(token, JWT_SECRET);
    const period = String(req.query.period || 'week').toLowerCase();
    const { buckets, grain, start, end } = buildActivityBuckets(period, req.query.from, req.query.to);

    // New signups per bucket (users.joined is typically YYYY-MM-DD)
    const signupRows = usersDb.prepare(`
      SELECT substr(joined, 1, 10) AS d, COUNT(*) AS c
      FROM users
      WHERE joined IS NOT NULL AND joined != ''
        AND substr(joined, 1, 10) >= ? AND substr(joined, 1, 10) <= ?
      GROUP BY substr(joined, 1, 10)
    `).all(start, end);
    const signupsByDay = {};
    signupRows.forEach(r => { signupsByDay[r.d] = r.c; });

    // Active users: distinct people who messaged, assessed, or rated in range
    const activeKeySet = {};
    function markActive(day, key) {
      if (!day || !key) return;
      const d = String(day).slice(0, 10);
      if (!activeKeySet[d]) activeKeySet[d] = new Set();
      activeKeySet[d].add(String(key));
    }

    try {
      usersDb.prepare(`
        SELECT substr(created_at, 1, 10) AS d, sender_id AS uid, sender_name AS uname
        FROM msg_messages
        WHERE created_at IS NOT NULL
          AND substr(created_at, 1, 10) >= ? AND substr(created_at, 1, 10) <= ?
      `).all(start, end).forEach(r => markActive(r.d, r.uid || r.uname));
    } catch (e) {}

    try {
      usersDb.prepare(`
        SELECT substr(COALESCE(assessed_at, created_at), 1, 10) AS d,
               student_id AS uid, student_name AS uname
        FROM assessments
        WHERE substr(COALESCE(assessed_at, created_at), 1, 10) >= ?
          AND substr(COALESCE(assessed_at, created_at), 1, 10) <= ?
      `).all(start, end).forEach(r => markActive(r.d, r.uid || r.uname));
    } catch (e) {}

    try {
      usersDb.prepare(`
        SELECT substr(created_at, 1, 10) AS d, student_id AS uid, staff_id AS sid
        FROM staff_ratings
        WHERE created_at IS NOT NULL
          AND substr(created_at, 1, 10) >= ? AND substr(created_at, 1, 10) <= ?
      `).all(start, end).forEach(r => {
        markActive(r.d, r.uid);
        markActive(r.d, r.sid);
      });
    } catch (e) {}

    function inBucket(day, b) {
      return day >= b.start && day <= b.end;
    }

    const labels = [];
    const signups = [];
    const active = [];

    buckets.forEach(b => {
      labels.push(b.label);
      let s = 0;
      Object.keys(signupsByDay).forEach(d => {
        if (inBucket(d, b)) s += signupsByDay[d];
      });
      signups.push(s);

      const union = new Set();
      Object.keys(activeKeySet).forEach(d => {
        if (inBucket(d, b)) activeKeySet[d].forEach(k => union.add(k));
      });
      active.push(union.size);
    });

    return res.json({
      period,
      grain,
      from: start,
      to: end,
      labels,
      signups,
      active,
      totals: {
        signups: signups.reduce((a, b) => a + b, 0),
        activePeak: active.length ? Math.max.apply(null, active) : 0
      }
    });
  } catch (err) {
    console.error('Dashboard activity error:', err);
    return res.status(401).json({ msg: 'Invalid token' });
  }
});

app.get('/api/tickets', (req, res) => {
  return res.json(tickets);
});

app.post('/api/tickets', (req, res) => {
  const newTicket = {
    id: Date.now(),
    ...req.body,
    status: 'pending',
    time: new Date().toLocaleString()
  };
  tickets.push(newTicket);
  return res.status(201).json(newTicket);
});

app.post('/api/tickets/:id/approve', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'No token' });

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const actorRole = String(decoded.role || '').toLowerCase();
    const canApprove =
      actorRole === 'super_admin' ||
      actorRole === 'admin' ||
      decoded.type === 'admin';
    if (!canApprove) {
      return res.status(403).json({ msg: 'Only admins can approve applications' });
    }

    const ticketId = parseInt(req.params.id, 10);
    const ticket = tickets.find(t => t.id === ticketId);

    if (!ticket || ticket.type !== 'staff_application') {
      return res.status(404).json({ msg: 'Ticket not found' });
    }

    // Approve as: staff | admin | moderator (default staff)
    const body = req.body || {};
    const targetRole = String(body.role || 'staff').toLowerCase();
    if (!['staff', 'admin', 'moderator'].includes(targetRole)) {
      return res.status(400).json({ msg: 'Role must be staff, admin, or moderator' });
    }

    const pending = usersDb.prepare(`
      SELECT * FROM users WHERE id = ? AND lower(role) = 'staff_pending'
    `).get(ticket.staffId);

    if (!pending) {
      return res.status(400).json({ msg: 'User already approved or not found' });
    }

    // Optional login credentials set by admin at approval time
    let loginUsername = String(body.username || '').trim();
    const plainPassword = String(body.password || '').trim();
    if (!loginUsername) {
      loginUsername = pending.username || pending.email || '';
    }
    if (plainPassword && plainPassword.length < 6) {
      return res.status(400).json({ msg: 'Password must be at least 6 characters' });
    }

    // Username uniqueness (other users + admins.json)
    const clashUser = usersDb.prepare(`
      SELECT id FROM users WHERE lower(username) = lower(?) AND id != ?
    `).get(loginUsername, pending.id);
    if (clashUser) {
      return res.status(409).json({ msg: 'Username already taken by another user' });
    }
    const adminsDataCheck = readJson('admins.json');
    const clashAdmin = (adminsDataCheck.admins || []).find(a =>
      String(a.username || '').toLowerCase() === loginUsername.toLowerCase()
    );
    if (clashAdmin) {
      return res.status(409).json({ msg: 'Username already taken by an admin/moderator' });
    }

    let hashedPassword = pending.password;
    if (plainPassword) {
      hashedPassword = await bcrypt.hash(plainPassword, 10);
    }

    // Subjects selected at approval (for staff mainly)
    let subjectsArr = [];
    if (Array.isArray(body.subjects)) {
      subjectsArr = body.subjects.map(s => String(s).trim()).filter(Boolean);
    } else if (typeof body.subjects === 'string' && body.subjects.trim()) {
      subjectsArr = body.subjects.split(/[,;|]/).map(s => s.trim()).filter(Boolean);
    }
    const subjectsJson = JSON.stringify(subjectsArr);

    if (targetRole === 'staff') {
      try {
        usersDb.prepare(`
          UPDATE users SET role = 'staff', username = ?, password = ?, subjects = ? WHERE id = ?
        `).run(loginUsername, hashedPassword, subjectsJson, pending.id);
      } catch (colErr) {
        usersDb.prepare(`
          UPDATE users SET role = 'staff', username = ?, password = ? WHERE id = ?
        `).run(loginUsername, hashedPassword, pending.id);
      }
    } else {
      // Promote application to admin / moderator → admins.json, remove pending user row
      const data = readJson('admins.json');
      const exists = (data.admins || []).find(a =>
        String(a.username).toLowerCase() === loginUsername.toLowerCase() ||
        String(a.email || '').toLowerCase() === String(pending.email || '').toLowerCase()
      );
      if (exists) {
        return res.status(409).json({ msg: 'An admin/moderator with this email or username already exists' });
      }
      const newAdmin = {
        id: Date.now(),
        username: loginUsername,
        email: pending.email,
        password: hashedPassword,
        name: pending.name,
        role: targetRole,
        image: pending.image || '',
        avatar: pending.image || '',
        createdAt: new Date().toISOString()
      };
      data.admins = data.admins || [];
      data.admins.push(newAdmin);
      writeJson('admins.json', data);
      usersDb.prepare(`DELETE FROM users WHERE id = ?`).run(pending.id);
    }

    ticket.status = 'approved';
    ticket.approvedRole = targetRole;
    ticket.approvedUsername = loginUsername;
    ticket.approvedAt = new Date().toLocaleString();

    return res.json({
      msg: `Application approved as ${targetRole}`,
      role: targetRole,
      username: loginUsername
    });
  } catch (err) {
    console.error('Approve ticket error:', err);
    return res.status(500).json({ msg: 'Server error' });
  }
});

/**
 * Promote / demote a team member.
 * Body: { role: 'staff' | 'admin' | 'moderator' }
 * Works for users-table staff and admins.json admin/moderator entries.
 */
app.post('/api/users/:id/role', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'No token provided' });

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const actorRole = String(decoded.role || '').toLowerCase();
    const canChange =
      actorRole === 'super_admin' ||
      actorRole === 'admin' ||
      decoded.type === 'admin';
    if (!canChange) {
      return res.status(403).json({ msg: 'Only admins can change roles' });
    }

    const targetRole = String((req.body && req.body.role) || '').toLowerCase();
    if (!['staff', 'admin', 'moderator'].includes(targetRole)) {
      return res.status(400).json({ msg: 'Role must be staff, admin, or moderator' });
    }

    const userId = req.params.id;
    const numericId = parseInt(userId, 10);

    // 1) Try users table (staff / pending / student)
    const dbUser = usersDb.prepare(`SELECT * FROM users WHERE id = ?`).get(numericId);
    if (dbUser) {
      const current = String(dbUser.role || '').toLowerCase();
      if (current === 'super_admin') {
        return res.status(403).json({ msg: 'Cannot change super admin role' });
      }

      if (targetRole === 'staff') {
        usersDb.prepare(`UPDATE users SET role = 'staff' WHERE id = ?`).run(dbUser.id);
        return res.json({
          msg: `${dbUser.name || dbUser.username} is now Staff`,
          id: dbUser.id,
          role: 'staff',
          source: 'users'
        });
      }

      // staff/pending/student → admin or moderator: move into admins.json
      const data = readJson('admins.json');
      const collision = (data.admins || []).find(a =>
        String(a.username).toLowerCase() === String(dbUser.username).toLowerCase() ||
        String(a.email || '').toLowerCase() === String(dbUser.email || '').toLowerCase()
      );
      if (collision) {
        return res.status(409).json({ msg: 'Username or email already exists among admins' });
      }
      const newAdmin = {
        id: Date.now(),
        username: dbUser.username || dbUser.email,
        email: dbUser.email,
        password: dbUser.password,
        name: dbUser.name,
        role: targetRole,
        image: dbUser.image || '',
        avatar: dbUser.image || '',
        createdAt: new Date().toISOString()
      };
      data.admins = data.admins || [];
      data.admins.push(newAdmin);
      writeJson('admins.json', data);
      usersDb.prepare(`DELETE FROM users WHERE id = ?`).run(dbUser.id);
      return res.json({
        msg: `${newAdmin.name || newAdmin.username} is now ${targetRole}`,
        id: newAdmin.id,
        role: targetRole,
        source: 'admins.json'
      });
    }

    // 2) Try admins.json (admin / moderator)
    const data = readJson('admins.json');
    const idx = (data.admins || []).findIndex(a => String(a.id) === String(userId));
    if (idx < 0) {
      return res.status(404).json({ msg: 'User not found' });
    }
    const adminRow = data.admins[idx];
    const currentAdminRole = String(adminRow.role || 'admin').toLowerCase();
    if (currentAdminRole === 'super_admin') {
      return res.status(403).json({ msg: 'Cannot change super admin role' });
    }

    if (targetRole === 'admin' || targetRole === 'moderator') {
      data.admins[idx].role = targetRole;
      writeJson('admins.json', data);
      return res.json({
        msg: `${adminRow.name || adminRow.username} is now ${targetRole}`,
        id: adminRow.id,
        role: targetRole,
        source: 'admins.json'
      });
    }

    // Demote admin/moderator → staff in users table
    const existsUser = usersDb.prepare(
      `SELECT id FROM users WHERE lower(username) = lower(?) OR lower(email) = lower(?)`
    ).get(adminRow.username, adminRow.email || adminRow.username);
    if (existsUser) {
      usersDb.prepare(`UPDATE users SET role = 'staff' WHERE id = ?`).run(existsUser.id);
      data.admins.splice(idx, 1);
      writeJson('admins.json', data);
      return res.json({
        msg: `${adminRow.name || adminRow.username} is now Staff`,
        id: existsUser.id,
        role: 'staff',
        source: 'users'
      });
    }

    const joined = new Date().toISOString().split('T')[0];
    const info = usersDb.prepare(`
      INSERT INTO users (username, email, password, name, school, role, bio, image, joined)
      VALUES (?, ?, ?, ?, ?, 'staff', '', ?, ?)
    `).run(
      adminRow.username,
      adminRow.email || adminRow.username,
      adminRow.password,
      adminRow.name || adminRow.username,
      'Staff',
      adminRow.image || adminRow.avatar || '',
      joined
    );
    data.admins.splice(idx, 1);
    writeJson('admins.json', data);
    return res.json({
      msg: `${adminRow.name || adminRow.username} is now Staff`,
      id: info.lastInsertRowid,
      role: 'staff',
      source: 'users'
    });
  } catch (err) {
    console.error('Change role error:', err);
    return res.status(401).json({ msg: 'Invalid or expired token' });
  }
});

app.delete('/api/admins/:id', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'No token provided' });

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.role !== 'super_admin') {
      return res.status(403).json({ msg: 'Only super admin can delete other admins' });
    }

    const id = parseInt(req.params.id);

    const data = readJson('admins.json');
    data.admins = (data.admins || []).filter(a => a.id !== id);

    const adminFound = (data.admins || []).length;

    if (adminFound) {
      writeJson('admins.json', data);
      return res.json({ msg: 'Admin deleted successfully' });
    }

    const deleteResult = usersDb.prepare(`
      DELETE FROM users WHERE id = ? AND role IN ('staff', 'staff_pending')
    `).run(id);

    if (deleteResult.changes > 0) {
      return res.json({ msg: 'Staff member deleted successfully' });
    }

    return res.status(404).json({ msg: 'Admin/Staff not found' });
  } catch (err) {
    console.error('Delete admin error:', err);
    return res.status(401).json({ msg: 'Invalid or expired token' });
  }
});


// ===================== ASSESSMENTS =====================

// Roles allowed to host classes / submit assessments (approved staff + env admins)
function isHostRole(decoded) {
  if (!decoded) return false;
  const role = String(decoded.role || '').toLowerCase();
  return role === 'super_admin' || role === 'admin' || role === 'moderator' || role === 'staff' || decoded.type === 'admin';
}

function requireHostAuth(req, res) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) {
    res.status(401).json({ msg: 'Login required' });
    return null;
  }
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!isHostRole(decoded)) {
      res.status(403).json({ msg: 'Only approved staff and administrators can perform this action' });
      return null;
    }
    return decoded;
  } catch (e) {
    res.status(401).json({ msg: 'Invalid or expired token' });
    return null;
  }
}


app.get('/api/students-list', (req, res) => {
  try {
    let viewer = null;
    const token = req.headers.authorization?.split(' ')[1];
    if (token) {
      try { viewer = jwt.verify(token, JWT_SECRET); } catch (e) {}
    }
    let sql = `SELECT id, name, username, email, school, grade, phone, owner_staff_id FROM users WHERE role = 'student'`;
    const params = [];
    if (viewer && isStaffLikeRole(viewer) && !isAdminLikeRole(viewer)) {
      const sid = resolveStaffDbId(viewer);
      if (sid) {
        const sc = staffScopeIds(sid), ph = qMarks(sc.length);
        sql += ` AND (owner_staff_id IN (${ph}) OR id IN (SELECT student_id FROM staff_follows WHERE staff_id IN (${ph})))`;
        params.push(...sc, ...sc);
      } else sql += ` AND 0`;
    }
    sql += ` ORDER BY name`;
    const rows = usersDb.prepare(sql).all(...params);
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

app.get('/api/assessments', (req, res) => {
  try {
    const { period = 'all', studentId, grade } = req.query;
    let sql = `SELECT * FROM assessments WHERE 1=1`;
    const params = [];

    if (studentId) {
      sql += ` AND student_id = ?`;
      params.push(studentId);
    }
    if (grade) {
      sql += ` AND grade = ?`;
      params.push(grade);
    }

    // Period filter (based on assessed_at date)
    const now = new Date();
    if (period === 'week') {
      const d = new Date(now); d.setDate(d.getDate() - 7);
      sql += ` AND date(assessed_at) >= date(?)`;
      params.push(d.toISOString().split('T')[0]);
    } else if (period === 'month') {
      const d = new Date(now); d.setMonth(d.getMonth() - 1);
      sql += ` AND date(assessed_at) >= date(?)`;
      params.push(d.toISOString().split('T')[0]);
    } else if (period === '3months') {
      const d = new Date(now); d.setMonth(d.getMonth() - 3);
      sql += ` AND date(assessed_at) >= date(?)`;
      params.push(d.toISOString().split('T')[0]);
    } else if (period === '6months') {
      const d = new Date(now); d.setMonth(d.getMonth() - 6);
      sql += ` AND date(assessed_at) >= date(?)`;
      params.push(d.toISOString().split('T')[0]);
    } else if (period === 'year') {
      const d = new Date(now); d.setFullYear(d.getFullYear() - 1);
      sql += ` AND date(assessed_at) >= date(?)`;
      params.push(d.toISOString().split('T')[0]);
    }

    sql += ` ORDER BY assessed_at DESC, id DESC`;
    const rows = usersDb.prepare(sql).all(...params);
    return res.json(rows);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ msg: 'Failed to load assessments' });
  }
});

app.get('/api/my-assessments', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'No token' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const { period = 'all', subject } = req.query;
    let sql = `SELECT * FROM assessments WHERE (student_id = ? OR lower(student_name) = lower(?))`;
    const params = [decoded.id, decoded.username || decoded.name || ''];

    const now = new Date();
    if (period === 'week') {
      const d = new Date(now); d.setDate(d.getDate() - 7);
      sql += ` AND date(assessed_at) >= date(?)`;
      params.push(d.toISOString().split('T')[0]);
    } else if (period === 'month') {
      const d = new Date(now); d.setMonth(d.getMonth() - 1);
      sql += ` AND date(assessed_at) >= date(?)`;
      params.push(d.toISOString().split('T')[0]);
    } else if (period === '3months') {
      const d = new Date(now); d.setMonth(d.getMonth() - 3);
      sql += ` AND date(assessed_at) >= date(?)`;
      params.push(d.toISOString().split('T')[0]);
    } else if (period === '6months') {
      const d = new Date(now); d.setMonth(d.getMonth() - 6);
      sql += ` AND date(assessed_at) >= date(?)`;
      params.push(d.toISOString().split('T')[0]);
    } else if (period === 'year') {
      const d = new Date(now); d.setFullYear(d.getFullYear() - 1);
      sql += ` AND date(assessed_at) >= date(?)`;
      params.push(d.toISOString().split('T')[0]);
    }
    if (subject && String(subject).trim()) {
      sql += ` AND lower(subject) = lower(?)`;
      params.push(String(subject).trim());
    }
    sql += ` ORDER BY assessed_at ASC`;
    const rows = usersDb.prepare(sql).all(...params);
    return res.json(rows);
  } catch (err) {
    return res.status(401).json({ msg: 'Invalid token' });
  }
});

app.post('/api/assessments', (req, res) => {
  const decoded = requireHostAuth(req, res);
  if (!decoded) return;
  try {
    const items = Array.isArray(req.body) ? req.body : [req.body];
    const insert = usersDb.prepare(`
      INSERT INTO assessments (student_id, student_name, grade, subject, score, supposed_score, percentage, assessed_at, uploaded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const results = [];
    const findStudent = usersDb.prepare(`SELECT id, name, grade FROM users WHERE role = 'student' AND (lower(name) = lower(?) OR lower(username) = lower(?) OR id = ?)`);

    for (const item of items) {
      const name = (item.name || item.NAMES || item.student_name || '').trim();
      const grade = (item.grade || item.GRADES || '').trim();
      const subject = (item.subject || item.SUBJECTS || 'Mathematics').trim();
      const score = parseFloat(item.score || item.SCORE || 0);
      const supposed = parseFloat(item.supposed_score || item['SUPPOSED SCORE'] || item.supposed || 100);
      if (!name || isNaN(score) || isNaN(supposed) || supposed <= 0) continue;

      const pct = Math.round((score / supposed) * 1000) / 10; // one decimal
      let studentId = item.student_id || null;
      const found = findStudent.get(name, name, studentId || 0);
      if (found) studentId = found.id;

      const assessedAt = item.date || item.assessed_at || new Date().toISOString().split('T')[0];
      const info = insert.run(studentId, name, grade || (found && found.grade) || '', subject, score, supposed, pct, assessedAt, decoded.username || 'system');
      results.push({ id: info.lastInsertRowid, name, percentage: pct });
    }

    return res.status(201).json({ msg: `Saved ${results.length} assessment(s)`, results });
  } catch (err) {
    console.error('Assessment upload error:', err);
    return res.status(500).json({ msg: 'Server error: ' + err.message });
  }
});

app.get('/api/performance-summary', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'No token' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const rows = usersDb.prepare(`
      SELECT percentage, assessed_at, subject
      FROM assessments
      WHERE student_id = ? OR lower(student_name) = lower(?)
      ORDER BY assessed_at ASC
    `).all(decoded.id, decoded.username || '');

    if (!rows.length) {
      return res.json({ overall: 0, count: 0, trend: [], bySubject: {} });
    }
    const overall = Math.round(rows.reduce((s, r) => s + r.percentage, 0) / rows.length);
    const bySubject = {};
    rows.forEach(r => {
      if (!bySubject[r.subject]) bySubject[r.subject] = [];
      bySubject[r.subject].push(r.percentage);
    });
    return res.json({
      overall,
      count: rows.length,
      trend: rows.map(r => ({ date: r.assessed_at, score: r.percentage, subject: r.subject })),
      bySubject
    });
  } catch (err) {
    return res.status(401).json({ msg: 'Invalid token' });
  }
});


// ===================== STAFF RATINGS =====================
// REAL cumulative rating (same for create-admin + approved staff):
//
// Each student vote ADDS points equal to the stars they chose:
//   1★ → +1 point, 2★ → +2, … 5★ → +5
// One vote per student (UNIQUE). Re-rating REPLACES that student's points
// (not stacked), so one person cannot spam.
//
// Displayed stars advance only when total points cross thresholds
// (a single 5★ vote cannot jump the staff to 5 stars).
//
// Thresholds (points required to show that star level):
//   1.0★ ≥ 1    1.5★ ≥ 5     2.0★ ≥ 10    2.5★ ≥ 18
//   3.0★ ≥ 28   3.5★ ≥ 42    4.0★ ≥ 60    4.5★ ≥ 85
//   5.0★ ≥ 120

const STAR_POINT_THRESHOLDS = [
  { stars: 0,   min: 0 },
  { stars: 1,   min: 1 },
  { stars: 1.5, min: 5 },
  { stars: 2,   min: 10 },
  { stars: 2.5, min: 18 },
  { stars: 3,   min: 28 },
  { stars: 3.5, min: 42 },
  { stars: 4,   min: 60 },
  { stars: 4.5, min: 85 },
  { stars: 5,   min: 120 }
];

function starsFromPoints(totalPoints) {
  const p = Number(totalPoints) || 0;
  let level = 0;
  for (const t of STAR_POINT_THRESHOLDS) {
    if (p >= t.min) level = t.stars;
  }
  return level;
}

function nextStarThreshold(totalPoints) {
  const p = Number(totalPoints) || 0;
  for (const t of STAR_POINT_THRESHOLDS) {
    if (t.min > p) return { nextStars: t.stars, pointsNeeded: t.min, pointsRemaining: t.min - p };
  }
  return { nextStars: 5, pointsNeeded: 120, pointsRemaining: 0 };
}

function computeStaffRating(staffId) {
  const sid = Number(staffId);
  if (!sid) {
    return {
      avg: 0, total: 0, sum: 0, points: 0, stars: 0,
      bayesian: 0, breakdown: [], method: 'cumulative_points'
    };
  }

  const row = usersDb.prepare(`
    SELECT
      COALESCE(SUM(CAST(rating AS REAL)), 0) AS sum_rating,
      COUNT(*) AS total
    FROM staff_ratings
    WHERE staff_id = ?
      AND student_id IS NOT NULL
      AND rating >= 1 AND rating <= 5
  `).get(sid);

  const total = Number(row && row.total) || 0;
  const sum = Number(row && row.sum_rating) || 0;
  // Points = sum of all star values contributed by students
  const points = sum;
  const stars = starsFromPoints(points);
  const avg = total > 0 ? Math.round((sum / total) * 10) / 10 : 0;
  const next = nextStarThreshold(points);

  const breakdown = usersDb.prepare(`
    SELECT rating, COUNT(*) AS count
    FROM staff_ratings
    WHERE staff_id = ? AND student_id IS NOT NULL AND rating >= 1 AND rating <= 5
    GROUP BY rating
    ORDER BY rating DESC
  `).all(sid);

  return {
    avg,
    total,
    sum,
    points,
    stars,
    nextStars: next.nextStars,
    pointsToNext: next.pointsRemaining,
    breakdown,
    method: 'cumulative_points',
    thresholds: STAR_POINT_THRESHOLDS
  };
}

function isRateableStaff(staffId) {
  const row = usersDb.prepare(
    `SELECT id FROM users WHERE id = ? AND lower(trim(role)) = 'staff'`
  ).get(Number(staffId));
  return !!row;
}

app.get('/api/staff-ratings', (req, res) => {
  try {
    let ids = [];
    if (req.query.ids) {
      ids = String(req.query.ids).split(',').map(x => parseInt(x, 10)).filter(Boolean);
    } else {
      ids = usersDb.prepare(`SELECT id FROM users WHERE lower(trim(role)) = 'staff'`).all().map(r => r.id);
    }

    // If a student is logged in, attach their vote per staff so UI matches
    let studentId = null;
    const token = req.headers.authorization?.split(' ')[1];
    if (token) {
      try {
        const decoded = jwt.verify(token, JWT_SECRET);
        if (decoded.id && String(decoded.role || '').toLowerCase() === 'student') {
          studentId = Number(decoded.id);
        }
      } catch (e) {}
    }

    const out = {};
    for (const id of ids) {
      if (!isRateableStaff(id)) {
        out[id] = { avg: 0, total: 0, sum: 0, points: 0, stars: 0, myRating: null, method: 'cumulative_points' };
        continue;
      }
      const stats = computeStaffRating(id);
      let myRating = null;
      if (studentId) {
        const mine = usersDb.prepare(
          `SELECT rating FROM staff_ratings WHERE staff_id = ? AND student_id = ?`
        ).get(id, studentId);
        if (mine) myRating = Number(mine.rating);
      }
      out[id] = Object.assign({}, stats, { myRating });
    }
    return res.json(out);
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

app.get('/api/staff-ratings/:staffId', (req, res) => {
  try {
    const staffId = parseInt(req.params.staffId, 10);
    if (!staffId) return res.status(400).json({ msg: 'Invalid staff id', stars: 0, points: 0, total: 0 });

    if (!isRateableStaff(staffId)) {
      return res.status(404).json({ msg: 'Staff not found', stars: 0, points: 0, total: 0, staffId });
    }

    const stats = computeStaffRating(staffId);
    let myRating = null;
    const token = req.headers.authorization?.split(' ')[1];
    if (token) {
      try {
        const decoded = jwt.verify(token, JWT_SECRET);
        if (decoded.id && String(decoded.role || '').toLowerCase() === 'student') {
          const mine = usersDb.prepare(
            `SELECT rating FROM staff_ratings WHERE staff_id = ? AND student_id = ?`
          ).get(staffId, Number(decoded.id));
          if (mine) myRating = Number(mine.rating);
        }
      } catch (e) {}
    }
    return res.json({
      staffId,
      avg: stats.avg,
      total: stats.total,
      sum: stats.sum,
      points: stats.points,
      stars: stats.stars,
      nextStars: stats.nextStars,
      pointsToNext: stats.pointsToNext,
      breakdown: stats.breakdown,
      method: stats.method,
      myRating
    });
  } catch (err) {
    return res.status(500).json({ msg: err.message, stars: 0, points: 0 });
  }
});

app.post('/api/staff-ratings', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required to rate staff' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.type === 'admin') {
      return res.status(403).json({ msg: 'Only students can rate staff' });
    }
    const studentId = Number(decoded.id);
    if (!studentId) {
      return res.status(400).json({ msg: 'Invalid student session — log in again' });
    }

    const studentRow = usersDb.prepare(
      `SELECT id, role, name, username FROM users WHERE id = ?`
    ).get(studentId);
    if (!studentRow || String(studentRow.role).toLowerCase() !== 'student') {
      return res.status(403).json({
        msg: 'Only registered students can rate. Each vote adds 1–5 points toward star thresholds.'
      });
    }

    const staffId = parseInt((req.body || {}).staff_id, 10);
    const r = parseInt((req.body || {}).rating, 10);
    if (!staffId || !Number.isFinite(r) || r < 1 || r > 5) {
      return res.status(400).json({ msg: 'staff_id and rating 1–5 required' });
    }
    if (!isRateableStaff(staffId)) {
      return res.status(404).json({ msg: 'Staff not found (must be approved/created staff)' });
    }
    if (staffId === studentId) {
      return res.status(403).json({ msg: 'You cannot rate yourself' });
    }

    // Upsert: this student's contribution is exactly `r` points (1–5), not stacked
    usersDb.prepare(`
      INSERT INTO staff_ratings (staff_id, student_id, student_name, rating)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(staff_id, student_id) DO UPDATE SET
        rating = excluded.rating,
        student_name = excluded.student_name,
        created_at = datetime('now')
    `).run(
      staffId,
      studentId,
      studentRow.name || studentRow.username || 'Student',
      r
    );

    const stats = computeStaffRating(staffId);
    return res.json({
      msg: 'Saved. Your ' + r + '★ added ' + r + ' point(s). Stars unlock by total points, not a single vote.',
      staffId,
      avg: stats.avg,
      total: stats.total,
      sum: stats.sum,
      points: stats.points,
      stars: stats.stars,
      nextStars: stats.nextStars,
      pointsToNext: stats.pointsToNext,
      myRating: r,
      method: stats.method
    });
  } catch (err) {
    console.error('Rating error:', err);
    return res.status(500).json({ msg: 'Rating failed: ' + err.message });
  }
});

// ===================== LIVE CLASS ROOMS =====================
/** Session port: shared number host sets; joiners must match. Not a server OS port. */
function normalizeSessionPort(raw) {
  const n = parseInt(String(raw == null ? '' : raw).trim(), 10);
  if (!Number.isFinite(n) || n < 1 || n > 65535) return null;
  return n;
}
function suggestSessionPort() {
  // Prefer user-friendly 4–5 digit ports (avoid reserved-looking low numbers)
  return 10000 + Math.floor(Math.random() * 50000);
}

app.post('/api/classes/start', (req, res) => {
  const decoded = requireHostAuth(req, res);
  if (!decoded) return;
  let host = decoded.name || decoded.username || 'Host';
  const hostId = decoded.id != null ? String(decoded.id) : '';
  const code = (req.body.code || '').trim().toUpperCase() || ('NOA-' + Math.random().toString(36).slice(2, 8).toUpperCase());
  if (liveClasses.has(code)) {
    const ex = liveClasses.get(code);
    // The server already opened this class at its scheduled time: the host just takes it over
    if (ex && String(ex.hostId) === hostId) {                     // the same host coming back (crash / closed browser) or taking over a scheduled room
      ex.hostJoined = true;
      try { if (ex.scheduledId) schedMarkHostJoined(ex.scheduledId); } catch (e) {}
      return res.json({ msg: 'Class started', code, port: ex.port, host: ex.host, endsAt: ex.endsAt, durationMinutes: ex.durationMinutes,
        title: ex.title, scheduledId: ex.scheduledId, settings: ex.settings || null });
    }
    return res.status(409).json({ msg: 'Class code already in use. Choose another.' });
  }
  let port = normalizeSessionPort(req.body.port);
  if (port == null) port = suggestSessionPort();
  // Ensure port uniqueness among live rooms (optional collision retry)
  const usedPorts = new Set();
  liveClasses.forEach((r) => { if (r && r.port != null) usedPorts.add(Number(r.port)); });
  if (usedPorts.has(port) && normalizeSessionPort(req.body.port) == null) {
    for (let i = 0; i < 20; i++) {
      const p = suggestSessionPort();
      if (!usedPorts.has(p)) { port = p; break; }
    }
  }
  const createdAt = new Date().toISOString();
  let durationMinutes = parseInt(req.body.durationMinutes, 10);
  if (!Number.isFinite(durationMinutes) || durationMinutes < 0) durationMinutes = 0;
  if (durationMinutes > 12 * 60) durationMinutes = 12 * 60;
  const endsAt = durationMinutes > 0
    ? new Date(Date.now() + durationMinutes * 60 * 1000).toISOString()
    : null;
  const room = {
    host,
    hostId,
    title: req.body.title || 'Olympiad Class',
    port,
    createdAt,
    endsAt,
    durationMinutes,
    participants: [],
    banned: [],
    sharedFile: null
  };
  liveClasses.set(code, room);
  saveLiveClassToDb(code, room);
  upsertClassHistory({
    code,
    port,
    host,
    hostId,
    title: req.body.title || 'Olympiad Class',
    createdAt,
    endsAt,
    status: 'live',
    endedAt: null
  });
  let schedSettingsOut = null;
  if (req.body.scheduleId) { try { schedSettingsOut = schedLinkOnStart(room, hostId, req.body.scheduleId); } catch (e) { console.error('[schedule] link failed', e.message); } }
  return res.json({ msg: 'Class started', code, port, host, endsAt, durationMinutes, scheduledId: room.scheduledId || null, settings: schedSettingsOut });
});

// Host lost the class (browser crash / closed tab)? These are the host's classes still running on the server, and whether the host is away.
app.get('/api/classes/mine-live', (req, res) => {
  const d = requireHostAuth(req, res); if (!d) return;
  const hostId = d.id != null ? String(d.id) : '';
  const out = [];
  liveClasses.forEach((room, code) => {
    if (!room || String(room.hostId) !== hostId) return;
    const sr = socketRooms.get(code); let hostPresent = false;
    if (sr) sr.forEach((m) => { if (m && m.isHost) hostPresent = true; });
    out.push({ code, port: room.port, title: room.title || 'Live class', endsAt: room.endsAt || null, durationMinutes: room.durationMinutes || 0,
      startedAt: room.createdAt, hostAway: !hostPresent, participants: sr ? sr.size : 0 });
  });
  res.json({ classes: out });
});

/** Admin / moderator: list ongoing + closed classes in a time window */
app.get('/api/classes/monitor', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!isAdminLikeRole(decoded)) {
      return res.status(403).json({ msg: 'Only admins and moderators can monitor classes' });
    }

    let hours = parseFloat(req.query.hours);
    if (!Number.isFinite(hours) || hours <= 0) hours = 24;
    hours = Math.min(hours, 24 * 90); // max 90 days
    const cutoff = Date.now() - hours * 60 * 60 * 1000;

    // Ongoing from live map
    const ongoing = [];
    liveClasses.forEach((room, code) => {
      const started = new Date(room.createdAt || 0).getTime();
      ongoing.push({
        code,
        port: room.port != null ? Number(room.port) : null,
        host: room.host || 'Host',
        hostId: room.hostId || '',
        title: room.title || 'Olympiad Class',
        createdAt: room.createdAt,
        endsAt: room.endsAt || null,
        endedAt: null,
        status: 'live',
        participants: (room.participants || []).length
      });
    });
    // Sort latest started first
    ongoing.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    // Closed from history within window (and not still live)
    const liveCodes = new Set(ongoing.map(o => String(o.code).toUpperCase()));
    const closed = loadClassHistory()
      .filter(s => {
        if (!s) return false;
        const code = String(s.code || '').toUpperCase();
        if (liveCodes.has(code) && !s.endedAt) return false;
        const ended = s.endedAt ? new Date(s.endedAt).getTime() : 0;
        const started = s.createdAt ? new Date(s.createdAt).getTime() : 0;
        const t = ended || started;
        return t >= cutoff && (s.status === 'closed' || s.endedAt);
      })
      .map(s => ({
        code: s.code,
        port: s.port != null ? Number(s.port) : null,
        host: s.host || 'Host',
        hostId: s.hostId || '',
        title: s.title || 'Olympiad Class',
        createdAt: s.createdAt,
        endedAt: s.endedAt,
        status: 'closed',
        participants: s.participantsCount || 0
      }));
    closed.sort((a, b) => {
      const tb = new Date(b.endedAt || b.createdAt).getTime();
      const ta = new Date(a.endedAt || a.createdAt).getTime();
      return tb - ta;
    });

    return res.json({ hours, ongoing, closed });
  } catch (e) {
    return res.status(401).json({ msg: 'Invalid or expired token' });
  }
});

app.get('/api/classes/:code', (req, res) => {
  const room = liveClasses.get(req.params.code.toUpperCase());
  if (!room) return res.status(404).json({ msg: 'Class not found or has ended' });
  // Do not hide port — joiners need the number the host shared (or from monitor)
  return res.json({
    code: req.params.code.toUpperCase(),
    host: room.host,
    hostId: room.hostId,
    title: room.title,
    port: room.port,
    createdAt: room.createdAt,
    participants: room.participants,
    sharedFile: room.sharedFile || null
  });
});

app.post('/api/classes/:code/join', (req, res) => {
  const code = req.params.code.toUpperCase();
  const room = liveClasses.get(code);
  if (!room) return res.status(404).json({ msg: 'Class not found. Check the code with your host.' });

  // The class host using the normal invite link (logged in on the same account) is recognised and let back in as the host
  try {
    const tk = req.headers.authorization && req.headers.authorization.split(' ')[1];
    if (tk) {
      const dec = jwt.verify(tk, JWT_SECRET);
      if (isHostRole(dec) && dec.id != null && String(dec.id) === String(room.hostId)) {
        room.hostJoined = true;
        try { if (room.scheduledId) schedMarkHostJoined(room.scheduledId); } catch (e) {}
        return res.json({ msg: 'Welcome back, host', isHost: true, code, port: room.port, host: room.host, title: room.title,
          endsAt: room.endsAt || null, durationMinutes: room.durationMinutes || 0, participants: room.participants || [] });
      }
    }
  } catch (e) { /* not a valid host token: join as a normal participant below */ }

  // Session port must match host (dynamic shared key — not a server firewall port)
  const givenPort = normalizeSessionPort(req.body.port);
  const roomPort = normalizeSessionPort(room.port);
  if (roomPort != null) {
    if (givenPort == null) {
      return res.status(400).json({
        msg: 'Enter the class port shared by the host (same number everyone agreed on).',
        needPort: true,
        // optional soft hint only when admin monitor already showed it — never invent
      });
    }
    if (givenPort !== roomPort) {
      return res.status(403).json({
        msg: 'Wrong class port. Ask the host for the current port number and try again.',
        needPort: true
      });
    }
  }

  const name = (req.body.name || 'Participant').trim();
  const email = (req.body.email || '').trim().toLowerCase();
  const userId = req.body.userId != null ? String(req.body.userId) : '';
  const banned = room.banned || [];
  const blocked =
    banned.includes(name.toLowerCase()) ||
    (email && banned.includes(email)) ||
    (userId && banned.includes('id:' + userId));
  if (blocked) {
    return res.status(403).json({ msg: 'You were removed from this class and cannot rejoin this code.' });
  }
  if (!room.participants.includes(name)) room.participants.push(name);
  saveLiveClassToDb(code, room);
  return res.json({
    msg: 'Joined',
    code,
    port: room.port,
    host: room.host,
    title: room.title,
    endsAt: room.endsAt || null,
    participants: room.participants
  });
});

/** Admin / moderator: force-end any live class for everyone */
app.post('/api/classes/:code/force-end', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!isAdminLikeRole(decoded)) {
      return res.status(403).json({ msg: 'Only admins and moderators can force-end classes' });
    }
    const code = String(req.params.code || '').toUpperCase();
    if (!code) return res.status(400).json({ msg: 'Class code required' });

    // Notify all sockets in the room
    try {
      io.to(code).emit('class-ended', { reason: 'An admin ended this class.', code });
      const room = socketRooms.get(code);
      if (room) {
        room.forEach((_, id) => {
          const s = io.sockets.sockets.get(id);
          if (s) {
            try { s.leave(code); } catch (e) {}
            s.data.roomCode = null;
          }
        });
        socketRooms.delete(code);
      }
    } catch (e) {
      console.error('force-end socket', e.message);
    }

    if (liveClasses.has(code)) {
      const lc = liveClasses.get(code);
      closeClassHistory(code);
      try {
        const sessions = loadClassHistory();
        const row = sessions.find(s => String(s.code).toUpperCase() === code && s.endedAt);
        if (row && lc) {
          row.participantsCount = (lc.participants || []).length;
          row.title = lc.title || row.title;
          row.host = lc.host || row.host;
          saveClassHistory(sessions);
        }
      } catch (e) {}
      liveClasses.delete(code);
      try { deleteLiveClassFromDb(code); } catch (e) {}
    } else {
      closeClassHistory(code);
    }
    return res.json({ msg: 'Class force-ended', code });
  } catch (e) {
    return res.status(401).json({ msg: 'Invalid or expired token' });
  }
});

const uploadShare = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });

/** Host uploads a file once; every participant (including late joiners) receives a link. */
app.post('/api/classes/:code/share-file', (req, res) => {
  const decoded = requireHostAuth(req, res);
  if (!decoded) return;
  uploadShare.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ msg: err.code === 'LIMIT_FILE_SIZE' ? 'File too large (max 50 MB)' : (err.message || 'Upload failed') });
    const code = String(req.params.code || '').toUpperCase();
    const room = liveClasses.get(code);
    if (!room) return res.status(404).json({ msg: 'Class not found' });
    if (!isAdminLikeRole(decoded) && String(room.hostId) !== String(decoded.id)) {
      return res.status(403).json({ msg: 'Only the host of this class can share files' });
    }
    if (!req.file) return res.status(400).json({ msg: 'No file received' });
    const file = {
      name: req.file.originalname || req.file.filename,
      type: req.file.mimetype || 'application/octet-stream',
      url: '/uploads/' + encodeURIComponent(req.file.filename),
      size: req.file.size
    };
    room.sharedFile = file;
    saveLiveClassToDb(code, room);
    const skipId = String((req.body && req.body.socketId) || '');
    const members = socketRooms.get(code);
    if (members) {
      members.forEach((_, id) => {
        if (id !== skipId) io.to(id).emit('file-share', { from: skipId, file });
      });
    }
    return res.json({ msg: 'File shared', file });
  });
});

app.post('/api/classes/:code/share', (req, res) => {
  const code = req.params.code.toUpperCase();
  const room = liveClasses.get(code);
  if (!room) return res.status(404).json({ msg: 'Class not found' });
  room.sharedFile = req.body.file || null; // { name, url or dataUrl }
  saveLiveClassToDb(code, room);
  return res.json({ msg: 'File shared', sharedFile: room.sharedFile });
});

app.delete('/api/classes/:code', (req, res) => {
  const code = req.params.code.toUpperCase();
  const room = liveClasses.get(code);
  if (room) {
    closeClassHistory(code);
    // Also stamp participant count on the closed history row
    try {
      const sessions = loadClassHistory();
      const row = sessions.find(s => String(s.code).toUpperCase() === code && s.endedAt);
      if (row) {
        row.participantsCount = (room.participants || []).length;
        row.title = room.title || row.title;
        row.host = room.host || row.host;
        saveClassHistory(sessions);
      }
    } catch (e) {}
  } else {
    closeClassHistory(code);
  }
  liveClasses.delete(code);
  deleteLiveClassFromDb(code);
  return res.json({ msg: 'Class ended' });
});

app.get('/api/top-assessments', (req, res) => {
  try {
    const subject = (req.query.subject || '').trim();
    const grade = (req.query.grade || '').trim();
    const nameQ = (req.query.name || '').trim();
    const period = (req.query.period || 'all').trim();
    const limit = Math.min(parseInt(req.query.limit, 10) || 30, 100);

    let viewer = null;
    const token = req.headers.authorization?.split(' ')[1];
    if (token) {
      try { viewer = jwt.verify(token, JWT_SECRET); } catch (e) { viewer = null; }
    }

    let sql = `
      SELECT a.student_name, a.subject, a.percentage, a.score, a.supposed_score, a.assessed_at, a.grade, a.student_id, a.uploaded_by
      FROM assessments a
      WHERE 1=1`;
    const params = [];

    // Staff: students they added OR students who follow them
    if (viewer && isStaffLikeRole(viewer) && !isAdminLikeRole(viewer)) {
      ensureStaffFollowsTable();
      const sid = resolveStaffDbId(viewer);
      if (sid) {
        const sc = staffScopeIds(sid), ph = qMarks(sc.length);
        sql += ` AND (
          a.student_id IN (
            SELECT id FROM users WHERE role = 'student' AND (
              owner_staff_id IN (${ph})
              OR id IN (SELECT student_id FROM staff_follows WHERE staff_id IN (${ph}))
            )
          )
          OR (
            a.student_id IS NULL
            AND lower(COALESCE(a.student_name, '')) IN (
              SELECT lower(name) FROM users WHERE role = 'student' AND (
                owner_staff_id IN (${ph})
                OR id IN (SELECT student_id FROM staff_follows WHERE staff_id IN (${ph}))
              )
            )
          )
        )`;
        params.push(...sc, ...sc, ...sc, ...sc);
      } else {
        return res.json([]);
      }
    }

    if (subject) {
      sql += ` AND lower(a.subject) = lower(?)`;
      params.push(subject);
    }
    if (grade) {
      sql += ` AND lower(COALESCE(a.grade, '')) = lower(?)`;
      params.push(grade);
    }
    if (nameQ) {
      sql += ` AND lower(COALESCE(a.student_name, '')) LIKE lower(?)`;
      params.push('%' + nameQ + '%');
    }

    const now = new Date();
    if (period === 'week') {
      const d = new Date(now); d.setDate(d.getDate() - 7);
      sql += ` AND date(a.assessed_at) >= date(?)`;
      params.push(d.toISOString().split('T')[0]);
    } else if (period === 'month') {
      const d = new Date(now); d.setMonth(d.getMonth() - 1);
      sql += ` AND date(a.assessed_at) >= date(?)`;
      params.push(d.toISOString().split('T')[0]);
    } else if (period === '3months') {
      const d = new Date(now); d.setMonth(d.getMonth() - 3);
      sql += ` AND date(a.assessed_at) >= date(?)`;
      params.push(d.toISOString().split('T')[0]);
    } else if (period === '6months') {
      const d = new Date(now); d.setMonth(d.getMonth() - 6);
      sql += ` AND date(a.assessed_at) >= date(?)`;
      params.push(d.toISOString().split('T')[0]);
    } else if (period === 'year') {
      const d = new Date(now); d.setFullYear(d.getFullYear() - 1);
      sql += ` AND date(a.assessed_at) >= date(?)`;
      params.push(d.toISOString().split('T')[0]);
    }

    sql += ` ORDER BY a.percentage DESC, a.assessed_at DESC LIMIT ?`;
    params.push(limit);
    const rows = usersDb.prepare(sql).all(...params);
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

/** Total unread message count across all channels the user can see */
app.get('/api/messages/unread-total', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const role = String(decoded.role || '').toLowerCase();
    let channelIds = [];

    if (role === 'super_admin' || role === 'admin' || role === 'moderator' || decoded.type === 'admin') {
      const staffUsers = usersDb.prepare(`SELECT id, name, username FROM users WHERE role = 'staff'`).all();
      for (const su of staffUsers) {
        const ch = ensureStaffChannel(su.id, su.name || su.username);
        channelIds.push(ch.id);
      }
      usersDb.prepare(`SELECT id FROM msg_channels WHERE type = 'broadcast'`).all()
        .forEach(r => channelIds.push(r.id));
    } else if (role === 'staff') {
      const sid = resolveStaffDbId(decoded) || decoded.id;
      const row = usersDb.prepare(`SELECT name FROM users WHERE id = ?`).get(sid);
      const ch = ensureStaffChannel(sid, (row && row.name) || decoded.username);
      channelIds.push(ch.id);
      usersDb.prepare(`SELECT id FROM msg_channels WHERE type = 'broadcast' AND closed = 0`).all()
        .forEach(r => channelIds.push(r.id));
    } else {
      // student: unread across followed staff + owner staff channels
      const visibleStaffIds = getStudentVisibleStaffIds(decoded.id);
      for (const sid of visibleStaffIds) {
        const staff = usersDb.prepare(
          `SELECT id, name, username FROM users WHERE id = ? AND lower(role) = 'staff'`
        ).get(sid);
        if (staff) {
          const ch = ensureStaffChannel(staff.id, staff.name || staff.username);
          channelIds.push(ch.id);
        }
      }
      usersDb.prepare(`SELECT id FROM msg_channels WHERE type = 'broadcast' AND closed = 0`).all()
        .forEach(r => channelIds.push(r.id));
    }

    channelIds = [...new Set(channelIds.filter(Boolean))];
    const userKey = decoded.id != null
      ? 'u:' + String(decoded.id)
      : 'u:' + String(decoded.username || 'anon');

    let total = 0;
    for (const cid of channelIds) {
      const readRow = usersDb.prepare(
        `SELECT last_read_id FROM msg_channel_reads WHERE user_key = ? AND channel_id = ?`
      ).get(userKey, cid);
      const lastRead = Number(readRow && readRow.last_read_id) || 0;
      const unreadRow = usersDb.prepare(`
        SELECT COUNT(1) as c FROM msg_messages
        WHERE channel_id = ? AND id > ?
          AND (
            length(trim(COALESCE(body, ''))) > 0
            OR length(trim(COALESCE(attachment_url, ''))) > 0
          )
      `).get(cid, lastRead);
      total += Number(unreadRow && unreadRow.c) || 0;
    }
    return res.json({ unread: total });
  } catch (err) {
    return res.status(401).json({ msg: 'Invalid token' });
  }
});



// ===================== QUIZ API =====================
function quizAuth(req, res) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) { res.status(401).json({ msg: 'Login required' }); return null; }
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (e) {
    res.status(401).json({ msg: 'Invalid token' });
    return null;
  }
}

function canManageQuizzes(decoded) {
  const r = String(decoded.role || '').toLowerCase();
  return r === 'staff' || r === 'admin' || r === 'super_admin' || r === 'moderator' || decoded.type === 'admin';
}

function isGlobalQuizRole(decoded) {
  const r = String(decoded.role || '').toLowerCase();
  return r === 'admin' || r === 'super_admin' || r === 'moderator' || decoded.type === 'admin';
}

function loadQuizQuestions(quizId, includeAnswers) {
  const rows = usersDb.prepare(
    `SELECT id, quiz_id, qtype, prompt, options_json, correct_answer, points, sort_order
     FROM quiz_questions WHERE quiz_id = ? ORDER BY sort_order ASC, id ASC`
  ).all(quizId);
  return rows.map(q => {
    let options = [];
    try { options = JSON.parse(q.options_json || '[]'); } catch (e) { options = []; }
    const out = {
      id: q.id,
      qtype: q.qtype || 'objective',
      prompt: q.prompt,
      options,
      points: Number(q.points) || 1,
      sort_order: q.sort_order
    };
    if (includeAnswers) out.correct_answer = q.correct_answer || '';
    return out;
  });
}

function studentLinkedToStaff(studentId, staffId) {
  if (!studentId || !staffId) return false;
  try {
    ensureStaffFollowsTable();
    const sc = staffScopeIds(staffId), ph = qMarks(sc.length);
    const owned = usersDb.prepare(
      `SELECT 1 FROM users WHERE id = ? AND role = 'student' AND owner_staff_id IN (${ph})`
    ).get(studentId, ...sc);
    if (owned) return true;
    const fol = usersDb.prepare(
      `SELECT 1 FROM staff_follows WHERE student_id = ? AND staff_id IN (${ph})`
    ).get(studentId, ...sc);
    return !!fol;
  } catch (e) {
    return false;
  }
}

function studentCanAccessQuiz(decoded, quiz) {
  const role = String(decoded.role || '').toLowerCase();
  if (role !== 'student') {
    // Staff/admin can always view their own or global when managing
    if (isGlobalQuizRole(decoded)) return true;
    if (Number(quiz.creator_id) === Number(decoded.id) || Number(quiz.creator_id) === Number(resolveStaffDbId(decoded))) return true;
    if (quiz.enabled && (quiz.scope === 'global' || isGlobalQuizRole({ role: quiz.creator_role }))) return true;
    return false;
  }
  if (!quiz.enabled) return false;
  const scope = String(quiz.scope || 'staff');
  const creatorIsGlobal = ['admin', 'super_admin', 'moderator'].includes(String(quiz.creator_role || '').toLowerCase()) || scope === 'global';
  if (creatorIsGlobal || scope === 'global') return true;
  return studentLinkedToStaff(decoded.id, quiz.creator_id);
}

function hasQuizAttempt(quizId, studentId) {
  return !!usersDb.prepare(
    `SELECT id FROM quiz_attempts WHERE quiz_id = ? AND student_id = ?`
  ).get(quizId, studentId);
}

function hasRetakeAllow(quizId, studentId) {
  try {
    if (usersDb.prepare(`SELECT 1 FROM quiz_retake_allows WHERE quiz_id = ? AND student_id = ?`).get(quizId, studentId)) return true;
  } catch (e) {}
  try {
    if (usersDb.prepare(`SELECT 1 FROM quiz_retakes WHERE quiz_id = ? AND student_id = ?`).get(quizId, studentId)) return true;
  } catch (e) {}
  return false;
}

function clearRetakeAllow(quizId, studentId) {
  try { usersDb.prepare(`DELETE FROM quiz_retake_allows WHERE quiz_id = ? AND student_id = ?`).run(quizId, studentId); } catch (e) {}
  try { usersDb.prepare(`DELETE FROM quiz_retakes WHERE quiz_id = ? AND student_id = ?`).run(quizId, studentId); } catch (e) {}
}

function normalizeAnswer(s) {
  return String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Compare student answer to key — supports letter (A/B) or full option text */
function answersMatch(given, correct, options) {
  const g = normalizeAnswer(given);
  const c = normalizeAnswer(correct);
  if (!g || !c) return false;
  if (g === c) return true;
  if (/^[a-e]$/.test(g) && /^[a-e]$/.test(c) && g === c) return true;
  const opts = Array.isArray(options) ? options : [];
  if (/^[a-e]$/.test(g)) {
    const idx = g.charCodeAt(0) - 97;
    if (opts[idx] && normalizeAnswer(opts[idx]) === c) return true;
  }
  if (/^[a-e]$/.test(c)) {
    const idx = c.charCodeAt(0) - 97;
    if (opts[idx] && normalizeAnswer(opts[idx]) === g) return true;
  }
  return false;
}

function isGlobalScopeQuiz(quiz) {
  if (!quiz) return false;
  const scope = String(quiz.scope || '').toLowerCase();
  const role = String(quiz.creator_role || '').toLowerCase();
  return scope === 'global' || role === 'admin' || role === 'super_admin' || role === 'moderator';
}

/** List quizzes for the current user
 *  ?mode=manage  → staff/admin editor list
 *  ?mode=take    → attemptable enabled quizzes (students + staff for global)
 */
app.get('/api/quizzes', (req, res) => {
  const decoded = quizAuth(req, res);
  if (!decoded) return;
  try {
    const role = String(decoded.role || '').toLowerCase();
    const mode = String(req.query.mode || '').toLowerCase();
    const wantTake = mode === 'take' || role === 'student';
    let rows = [];

    if (wantTake) {
      // Attemptable: enabled, access rules, not already submitted (unless retake)
      rows = usersDb.prepare(
        `SELECT * FROM quizzes WHERE enabled = 1 ORDER BY updated_at DESC`
      ).all().filter(q => {
        if (role === 'student') {
          if (!studentCanAccessQuiz(decoded, q)) return false;
        } else if (role === 'staff') {
          // Staff may attempt admin/moderator (global) quizzes only
          if (!isGlobalScopeQuiz(q)) return false;
        } else if (isGlobalQuizRole(decoded)) {
          // Admins/mods can preview-attempt any enabled quiz
        } else {
          return false;
        }
        if (hasQuizAttempt(q.id, decoded.id) && !hasRetakeAllow(q.id, decoded.id)) return false;
        return true;
      });
    } else if (canManageQuizzes(decoded) && role !== 'student') {
      if (isGlobalQuizRole(decoded)) {
        rows = usersDb.prepare(`SELECT * FROM quizzes ORDER BY updated_at DESC, id DESC`).all();
      } else {
        const sid = resolveStaffDbId(decoded) || decoded.id;
        rows = usersDb.prepare(
          `SELECT * FROM quizzes WHERE creator_id = ? OR (enabled = 1 AND (scope = 'global' OR lower(creator_role) IN ('admin','super_admin','moderator'))) ORDER BY updated_at DESC`
        ).all(sid);
      }
    } else {
      rows = [];
    }

    const out = rows.map(q => {
      const qCount = usersDb.prepare(`SELECT COUNT(1) AS c FROM quiz_questions WHERE quiz_id = ?`).get(q.id);
      const attempted = hasQuizAttempt(q.id, decoded.id);
      const retake = hasRetakeAllow(q.id, decoded.id);
      return Object.assign({}, q, {
        questionCount: Number(qCount && qCount.c) || 0,
        attempted,
        retakeAllowed: retake,
        global: isGlobalScopeQuiz(q)
      });
    });
    return res.json(out);
  } catch (err) {
    console.error('quizzes list', err);
    return res.status(500).json({ msg: err.message });
  }
});

app.post('/api/quizzes', (req, res) => {
  const decoded = quizAuth(req, res);
  if (!decoded) return;
  if (!canManageQuizzes(decoded) || String(decoded.role || '').toLowerCase() === 'student') {
    return res.status(403).json({ msg: 'Only staff, moderators, or admins can create quizzes' });
  }
  try {
    const body = req.body || {};
    const title = String(body.title || 'Untitled Quiz').trim() || 'Untitled Quiz';
    const subject = String(body.subject || 'Quiz').trim() || 'Quiz';
    const description = String(body.description || '').trim();
    const role = String(decoded.role || 'staff').toLowerCase();
    const scope = isGlobalQuizRole(decoded) ? 'global' : 'staff';
    const creatorId = isGlobalQuizRole(decoded) ? (decoded.id || 0) : (resolveStaffDbId(decoded) || decoded.id);
    const name = decoded.name || decoded.username || 'Staff';
    const info = usersDb.prepare(`
      INSERT INTO quizzes (title, subject, description, creator_id, creator_role, creator_name, enabled, scope, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, datetime('now'), datetime('now'))
    `).run(title, subject, description, creatorId, role, name, scope);
    const quiz = usersDb.prepare(`SELECT * FROM quizzes WHERE id = ?`).get(info.lastInsertRowid);
    return res.status(201).json(quiz);
  } catch (err) {
    // description column may be missing on very old DBs
    try {
      const body = req.body || {};
      const title = String(body.title || 'Untitled Quiz').trim() || 'Untitled Quiz';
      const subject = String(body.subject || 'Quiz').trim() || 'Quiz';
      const role = String(decoded.role || 'staff').toLowerCase();
      const scope = isGlobalQuizRole(decoded) ? 'global' : 'staff';
      const creatorId = isGlobalQuizRole(decoded) ? (decoded.id || 0) : (resolveStaffDbId(decoded) || decoded.id);
      const name = decoded.name || decoded.username || 'Staff';
      const info = usersDb.prepare(`
        INSERT INTO quizzes (title, subject, creator_id, creator_role, creator_name, enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, datetime('now'), datetime('now'))
      `).run(title, subject, creatorId, role, name);
      try { usersDb.prepare(`UPDATE quizzes SET scope = ? WHERE id = ?`).run(scope, info.lastInsertRowid); } catch (e) {}
      const quiz = usersDb.prepare(`SELECT * FROM quizzes WHERE id = ?`).get(info.lastInsertRowid);
      return res.status(201).json(quiz);
    } catch (err2) {
      return res.status(500).json({ msg: err2.message });
    }
  }
});

app.get('/api/quizzes/:id', (req, res) => {
  const decoded = quizAuth(req, res);
  if (!decoded) return;
  try {
    const quiz = usersDb.prepare(`SELECT * FROM quizzes WHERE id = ?`).get(req.params.id);
    if (!quiz) return res.status(404).json({ msg: 'Quiz not found' });
    const role = String(decoded.role || '').toLowerCase();
    const isManager = canManageQuizzes(decoded) && role !== 'student';
    const isOwner = isManager && (
      isGlobalQuizRole(decoded) ||
      Number(quiz.creator_id) === Number(decoded.id) ||
      Number(quiz.creator_id) === Number(resolveStaffDbId(decoded))
    );
    if (!isOwner && !studentCanAccessQuiz(decoded, quiz)) {
      return res.status(403).json({ msg: 'Not allowed to view this quiz' });
    }
    if (role === 'student') {
      if (hasQuizAttempt(quiz.id, decoded.id) && !hasRetakeAllow(quiz.id, decoded.id)) {
        return res.status(403).json({ msg: 'You already submitted this quiz' });
      }
    }
    const includeAnswers = isOwner;
    const questions = loadQuizQuestions(quiz.id, includeAnswers);
    return res.json({ quiz, questions });
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

app.put('/api/quizzes/:id', (req, res) => {
  const decoded = quizAuth(req, res);
  if (!decoded) return;
  if (!canManageQuizzes(decoded)) return res.status(403).json({ msg: 'Forbidden' });
  try {
    const quiz = usersDb.prepare(`SELECT * FROM quizzes WHERE id = ?`).get(req.params.id);
    if (!quiz) return res.status(404).json({ msg: 'Not found' });
    if (!isGlobalQuizRole(decoded) && Number(quiz.creator_id) !== Number(resolveStaffDbId(decoded) || decoded.id)) {
      return res.status(403).json({ msg: 'You can only edit your own quizzes' });
    }
    const body = req.body || {};
    const title = body.title != null ? String(body.title).trim() : quiz.title;
    const subject = body.subject != null ? String(body.subject).trim() : quiz.subject;
    const description = body.description != null ? String(body.description).trim() : (quiz.description || '');
    try {
      usersDb.prepare(`
        UPDATE quizzes SET title = ?, subject = ?, description = ?, updated_at = datetime('now') WHERE id = ?
      `).run(title, subject, description, quiz.id);
    } catch (e) {
      usersDb.prepare(`
        UPDATE quizzes SET title = ?, subject = ?, updated_at = datetime('now') WHERE id = ?
      `).run(title, subject, quiz.id);
    }
    // Replace questions if provided
    if (Array.isArray(body.questions)) {
      usersDb.prepare(`DELETE FROM quiz_questions WHERE quiz_id = ?`).run(quiz.id);
      const ins = usersDb.prepare(`
        INSERT INTO quiz_questions (quiz_id, qtype, prompt, options_json, correct_answer, points, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      body.questions.forEach((q, i) => {
        const qtype = String(q.qtype || 'objective').toLowerCase() === 'subjective' ? 'subjective' : 'objective';
        const prompt = String(q.prompt || '').trim();
        if (!prompt) return;
        const options = Array.isArray(q.options) ? q.options.map(o => String(o || '').trim()).filter(Boolean) : [];
        const correct = String(q.correct_answer != null ? q.correct_answer : '').trim();
        const points = Number(q.points) > 0 ? Number(q.points) : 1;
        ins.run(quiz.id, qtype, prompt, JSON.stringify(options), correct, points, i);
      });
    }
    const updated = usersDb.prepare(`SELECT * FROM quizzes WHERE id = ?`).get(quiz.id);
    return res.json({ quiz: updated, questions: loadQuizQuestions(quiz.id, true) });
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

app.post('/api/quizzes/:id/enable', (req, res) => {
  const decoded = quizAuth(req, res);
  if (!decoded) return;
  if (!canManageQuizzes(decoded)) return res.status(403).json({ msg: 'Forbidden' });
  try {
    const quiz = usersDb.prepare(`SELECT * FROM quizzes WHERE id = ?`).get(req.params.id);
    if (!quiz) return res.status(404).json({ msg: 'Not found' });
    if (!isGlobalQuizRole(decoded) && Number(quiz.creator_id) !== Number(resolveStaffDbId(decoded) || decoded.id)) {
      return res.status(403).json({ msg: 'Not your quiz' });
    }
    const count = usersDb.prepare(`SELECT COUNT(1) AS c FROM quiz_questions WHERE quiz_id = ?`).get(quiz.id);
    if (!count || !count.c) return res.status(400).json({ msg: 'Add at least one question before enabling' });
    usersDb.prepare(`UPDATE quizzes SET enabled = 1, updated_at = datetime('now') WHERE id = ?`).run(quiz.id);
    return res.json({ msg: 'Quiz enabled', enabled: 1 });
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

app.post('/api/quizzes/:id/disable', (req, res) => {
  const decoded = quizAuth(req, res);
  if (!decoded) return;
  if (!canManageQuizzes(decoded)) return res.status(403).json({ msg: 'Forbidden' });
  try {
    const quiz = usersDb.prepare(`SELECT * FROM quizzes WHERE id = ?`).get(req.params.id);
    if (!quiz) return res.status(404).json({ msg: 'Not found' });
    if (!isGlobalQuizRole(decoded) && Number(quiz.creator_id) !== Number(resolveStaffDbId(decoded) || decoded.id)) {
      return res.status(403).json({ msg: 'Not your quiz' });
    }
    usersDb.prepare(`UPDATE quizzes SET enabled = 0, updated_at = datetime('now') WHERE id = ?`).run(quiz.id);
    return res.json({ msg: 'Quiz disabled', enabled: 0 });
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

app.delete('/api/quizzes/:id', (req, res) => {
  const decoded = quizAuth(req, res);
  if (!decoded) return;
  if (!canManageQuizzes(decoded)) return res.status(403).json({ msg: 'Forbidden' });
  try {
    const quiz = usersDb.prepare(`SELECT * FROM quizzes WHERE id = ?`).get(req.params.id);
    if (!quiz) return res.status(404).json({ msg: 'Not found' });
    if (!isGlobalQuizRole(decoded) && Number(quiz.creator_id) !== Number(resolveStaffDbId(decoded) || decoded.id)) {
      return res.status(403).json({ msg: 'Not your quiz' });
    }
    usersDb.prepare(`DELETE FROM quiz_questions WHERE quiz_id = ?`).run(quiz.id);
    usersDb.prepare(`DELETE FROM quiz_attempts WHERE quiz_id = ?`).run(quiz.id);
    clearRetakeAllow(quiz.id, null);
    try { usersDb.prepare(`DELETE FROM quiz_retake_allows WHERE quiz_id = ?`).run(quiz.id); } catch (e) {}
    try { usersDb.prepare(`DELETE FROM quiz_retakes WHERE quiz_id = ?`).run(quiz.id); } catch (e) {}
    usersDb.prepare(`DELETE FROM quizzes WHERE id = ?`).run(quiz.id);
    return res.json({ msg: 'Quiz deleted' });
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

/** Allow a student to retake (search + grant) */
app.post('/api/quizzes/:id/allow-retake', (req, res) => {
  const decoded = quizAuth(req, res);
  if (!decoded) return;
  if (!canManageQuizzes(decoded)) return res.status(403).json({ msg: 'Forbidden' });
  try {
    const quiz = usersDb.prepare(`SELECT * FROM quizzes WHERE id = ?`).get(req.params.id);
    if (!quiz) return res.status(404).json({ msg: 'Not found' });
    if (!isGlobalQuizRole(decoded) && Number(quiz.creator_id) !== Number(resolveStaffDbId(decoded) || decoded.id)) {
      return res.status(403).json({ msg: 'Not your quiz' });
    }
    const studentId = parseInt((req.body || {}).studentId || (req.body || {}).student_id, 10);
    if (!studentId) return res.status(400).json({ msg: 'studentId required' });
    const st = usersDb.prepare(`SELECT id, name, username FROM users WHERE id = ? AND role = 'student'`).get(studentId);
    if (!st) return res.status(404).json({ msg: 'Student not found' });
    // Delete previous attempt so they can write again; new submit replaces score
    usersDb.prepare(`DELETE FROM quiz_attempts WHERE quiz_id = ? AND student_id = ?`).run(quiz.id, studentId);
    try {
      usersDb.prepare(`
        INSERT INTO quiz_retake_allows (quiz_id, student_id, granted_by, granted_at)
        VALUES (?, ?, ?, datetime('now'))
        ON CONFLICT(quiz_id, student_id) DO UPDATE SET granted_by = excluded.granted_by, granted_at = datetime('now')
      `).run(quiz.id, studentId, decoded.id || null);
    } catch (e) {
      try {
        usersDb.prepare(`
          INSERT OR REPLACE INTO quiz_retakes (quiz_id, student_id, allowed_by, allowed_at)
          VALUES (?, ?, ?, datetime('now'))
        `).run(quiz.id, studentId, decoded.id || null);
      } catch (e2) {}
    }
    // Remove old assessment rows for this quiz subject marker if present
    try {
      usersDb.prepare(`
        DELETE FROM assessments WHERE student_id = ? AND subject = ? AND uploaded_by LIKE 'quiz:%'
      `).run(studentId, quiz.subject || 'Quiz');
    } catch (e) {}
    return res.json({ msg: 'Retake allowed for ' + (st.name || st.username), studentId });
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

app.get('/api/quizzes/:id/students-search', (req, res) => {
  const decoded = quizAuth(req, res);
  if (!decoded) return;
  if (!canManageQuizzes(decoded)) return res.status(403).json({ msg: 'Forbidden' });
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    if (q.length < 1) return res.json([]);
    let sql = `SELECT id, name, username, email, grade FROM users WHERE role = 'student' AND (
      lower(name) LIKE ? OR lower(username) LIKE ? OR lower(email) LIKE ?
    )`;
    const params = ['%' + q + '%', '%' + q + '%', '%' + q + '%'];
    if (!isGlobalQuizRole(decoded)) {
      const sid = resolveStaffDbId(decoded) || decoded.id;
      ensureStaffFollowsTable();
      const sc = staffScopeIds(sid), ph = qMarks(sc.length);
      sql += ` AND (owner_staff_id IN (${ph}) OR id IN (SELECT student_id FROM staff_follows WHERE staff_id IN (${ph})))`;
      params.push(...sc, ...sc);
    }
    sql += ` ORDER BY name LIMIT 30`;
    return res.json(usersDb.prepare(sql).all(...params));
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

/** Submit quiz attempt — auto score; % out of 100; one attempt unless retake allowed */
app.post('/api/quizzes/:id/submit', (req, res) => {
  const decoded = quizAuth(req, res);
  if (!decoded) return;
  const role = String(decoded.role || '').toLowerCase();
  const isStudent = role === 'student';
  const isStaffTaker = role === 'staff';
  if (!isStudent && !isStaffTaker && !isGlobalQuizRole(decoded)) {
    return res.status(403).json({ msg: 'Not allowed to submit this quiz' });
  }
  try {
    const quiz = usersDb.prepare(`SELECT * FROM quizzes WHERE id = ?`).get(req.params.id);
    if (!quiz) return res.status(404).json({ msg: 'Quiz not found' });
    if (!quiz.enabled) return res.status(400).json({ msg: 'Quiz is not enabled' });

    if (isStudent) {
      if (!studentCanAccessQuiz(decoded, quiz)) return res.status(403).json({ msg: 'Not allowed' });
    } else if (isStaffTaker) {
      if (!isGlobalScopeQuiz(quiz)) return res.status(403).json({ msg: 'Staff may only attempt platform (admin/mod) quizzes' });
    }

    const hadAttempt = hasQuizAttempt(quiz.id, decoded.id);
    const retake = hasRetakeAllow(quiz.id, decoded.id);
    if (hadAttempt && !retake) {
      return res.status(400).json({ msg: 'Already submitted. Ask staff to allow a retake.' });
    }

    const questions = usersDb.prepare(
      `SELECT * FROM quiz_questions WHERE quiz_id = ? ORDER BY sort_order, id`
    ).all(quiz.id);
    if (!questions.length) return res.status(400).json({ msg: 'Quiz has no questions' });

    const answers = (req.body && req.body.answers) || {};
    let score = 0;
    let maxScore = 0;
    questions.forEach(q => {
      const pts = Number(q.points) > 0 ? Number(q.points) : 1;
      maxScore += pts;
      const given = answers[String(q.id)] != null ? answers[String(q.id)] : answers[q.id];
      let options = [];
      try { options = JSON.parse(q.options_json || '[]'); } catch (e) { options = []; }
      // Equal weight per question → percentage out of 100
      if (answersMatch(given, q.correct_answer, options)) score += pts;
    });
    const percentage = maxScore > 0 ? Math.round((score / maxScore) * 1000) / 10 : 0;

    // Replace attempt (retake overwrites previous)
    usersDb.prepare(`DELETE FROM quiz_attempts WHERE quiz_id = ? AND student_id = ?`).run(quiz.id, decoded.id);
    const st = usersDb.prepare(`SELECT name, username, grade, role FROM users WHERE id = ?`).get(decoded.id);
    const studentName = (st && (st.name || st.username)) || decoded.username || 'User';
    try {
      usersDb.prepare(`
        INSERT INTO quiz_attempts (quiz_id, student_id, student_name, score, supposed_score, percentage, answers_json, submitted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(quiz.id, decoded.id, studentName, score, maxScore, percentage, JSON.stringify(answers));
    } catch (e) {
      usersDb.prepare(`
        INSERT INTO quiz_attempts (quiz_id, student_id, score, max_score, percentage, answers_json, submitted_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(quiz.id, decoded.id, score, maxScore, percentage, JSON.stringify(answers));
    }
    clearRetakeAllow(quiz.id, decoded.id);

    // Register under student assessments only (out of 100)
    if (isStudent) {
      const subject = String(quiz.subject || quiz.title || 'Quiz').slice(0, 80);
      try {
        usersDb.prepare(`
          DELETE FROM assessments WHERE student_id = ? AND uploaded_by = ?
        `).run(decoded.id, 'quiz:' + quiz.id);
      } catch (e) {}
      usersDb.prepare(`
        INSERT INTO assessments (student_id, student_name, grade, subject, score, supposed_score, percentage, assessed_at, uploaded_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        decoded.id,
        studentName,
        (st && st.grade) || '',
        subject,
        percentage,
        100,
        percentage,
        new Date().toISOString().split('T')[0],
        'quiz:' + quiz.id
      );
    }

    return res.json({
      msg: 'Submitted',
      score,
      supposed_score: maxScore,
      percentage,
      outOf100: percentage
    });
  } catch (err) {
    console.error('quiz submit', err);
    return res.status(500).json({ msg: err.message });
  }
});

/** Upload a document to help build questions — returns extracted text */
app.post('/api/quizzes/upload-doc', upload.single('file'), (req, res) => {
  const decoded = quizAuth(req, res);
  if (!decoded) return;
  if (!canManageQuizzes(decoded)) return res.status(403).json({ msg: 'Forbidden' });
  try {
    if (!req.file) return res.status(400).json({ msg: 'File required' });
    const name = req.file.originalname || req.file.filename;
    const fp = req.file.path;
    let text = '';
    const lower = name.toLowerCase();
    if (lower.endsWith('.txt') || lower.endsWith('.csv') || lower.endsWith('.md')) {
      text = fs.readFileSync(fp, 'utf8');
    } else {
      // Binary docs: return path only; staff pastes/edits questions manually
      text = '';
    }
    return res.json({
      msg: 'Uploaded',
      filename: name,
      url: '/uploads/' + req.file.filename,
      text: String(text || '').slice(0, 20000),
      hint: text
        ? 'Text extracted. Review and turn lines into questions below.'
        : 'File saved. Open it and type questions into the quiz editor.'
    });
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});


// ===================== AI KNOWLEDGE ASSISTANT (V5 — HYPER-HUMAN) =====================
const AI_DB_FILE = 'database.json'; // stored in Supabase json_documents
const AI_CONV_FILE = path.join(__dirname, 'ai-conversations.json'); // legacy; chats are in ai_* tables

function readAiDb() {
  try {
    const data = readJson(AI_DB_FILE);
    if (data && (data.knowledge || data.behaviorals || data.behavior)) return data;
  } catch (e) {}
  return { behaviorals: '', behavior: null, knowledge: [] };
}
function writeAiDb(data) {
  writeJson(AI_DB_FILE, data || { behaviorals: '', behavior: null, knowledge: [] });
}

const AI_CONV_TTL_MS = 24 * 60 * 60 * 1000;

function conversationLastActivity(conv) {
  if (!conv) return 0;
  if (conv.updatedAt) { const t = Date.parse(conv.updatedAt); if (!Number.isNaN(t)) return t; }
  const msgs = conv.messages || [];
  if (msgs.length) { const t = Date.parse(msgs[msgs.length - 1].at || ''); if (!Number.isNaN(t)) return t; }
  if (conv.createdAt) { const t = Date.parse(conv.createdAt); if (!Number.isNaN(t)) return t; }
  return 0;
}
function isConversationExpired(conv) {
  const last = conversationLastActivity(conv);
  if (!last) return true;
  return (Date.now() - last) > AI_CONV_TTL_MS;
}

function aiRowToConv(row) {
  if (!row) return null;
  const messageRows = usersDb.prepare(
    `SELECT role, text, by_name, at FROM ai_messages WHERE conversation_id = ? ORDER BY id ASC`
  ).all(row.id);
  const messages = (messageRows || []).map(m => ({
    role: m.role,
    text: m.text,
    at: m.at,
    ...(m.by_name ? { by: m.by_name } : {})
  }));
  return {
    id: row.id,
    visitorId: row.visitor_id || '',
    name: row.name || '',
    email: row.email || '',
    phone: row.phone || '',
    summary: row.summary || '',
    status: row.status || 'ai',
    unreadModerator: !!Number(row.unread_moderator),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messages
  };
}

function saveAiConversationToDb(conv) {
  if (!conv || !conv.id) return;
  usersDb.prepare(`
    INSERT INTO ai_conversations (id, visitor_id, name, email, phone, summary, status, unread_moderator, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      visitor_id = excluded.visitor_id,
      name = excluded.name,
      email = excluded.email,
      phone = excluded.phone,
      summary = excluded.summary,
      status = excluded.status,
      unread_moderator = excluded.unread_moderator,
      updated_at = excluded.updated_at
  `).run(
    String(conv.id),
    String(conv.visitorId || ''),
    String(conv.name || ''),
    String(conv.email || ''),
    String(conv.phone || ''),
    String(conv.summary || ''),
    String(conv.status || 'ai'),
    conv.unreadModerator ? 1 : 0,
    conv.createdAt || new Date().toISOString(),
    conv.updatedAt || new Date().toISOString()
  );

  usersDb.prepare(`DELETE FROM ai_messages WHERE conversation_id = ?`).run(conv.id);
  const ins = usersDb.prepare(
    `INSERT INTO ai_messages (conversation_id, role, text, by_name, at) VALUES (?, ?, ?, ?, ?)`
  );
  const msgs = Array.isArray(conv.messages) ? conv.messages : [];
  for (const m of msgs) {
    ins.run(
      conv.id,
      String(m.role || 'user'),
      String(m.text || ''),
      String(m.by || ''),
      String(m.at || new Date().toISOString())
    );
  }
}

function deleteAiConversationFromDb(id) {
  if (!id) return;
  usersDb.prepare(`DELETE FROM ai_messages WHERE conversation_id = ?`).run(id);
  usersDb.prepare(`DELETE FROM ai_conversations WHERE id = ?`).run(id);
}

function loadAllAiConversationsFromDb() {
  const rows = usersDb.prepare(
    `SELECT * FROM ai_conversations ORDER BY updated_at DESC`
  ).all();
  return (rows || []).map(aiRowToConv);
}

/** One-time import from legacy ai-conversations.json into Supabase */
function migrateAiConversationsFromJson() {
  try {
    if (!fs.existsSync(AI_CONV_FILE)) return;
    const countRow = usersDb.prepare(`SELECT COUNT(1) AS c FROM ai_conversations`).get();
    const count = countRow && (countRow.c != null ? countRow.c : countRow.count);
    if (Number(count) > 0) {
      try { fs.renameSync(AI_CONV_FILE, AI_CONV_FILE + '.migrated'); } catch (e) {}
      return;
    }
    let data;
    try {
      data = JSON.parse(fs.readFileSync(AI_CONV_FILE, 'utf8'));
    } catch (e) {
      return;
    }
    const list = (data && data.conversations) || [];
    if (!list.length) {
      try { fs.renameSync(AI_CONV_FILE, AI_CONV_FILE + '.migrated'); } catch (e) {}
      return;
    }
    for (const c of list) {
      if (!c || !c.id) continue;
      saveAiConversationToDb(c);
    }
    try { fs.renameSync(AI_CONV_FILE, AI_CONV_FILE + '.migrated'); } catch (e) {}
    console.log('[AI] Migrated ' + list.length + ' conversation(s) from ai-conversations.json → Supabase');
  } catch (err) {
    console.error('[AI] Conversation migration error:', err.message);
  }
}

try { migrateAiConversationsFromJson(); } catch (e) {}

/** Compatible shape: { conversations: [...] } backed by Supabase (usersDb) */
function readAiConv() {
  try {
    return { conversations: loadAllAiConversationsFromDb() };
  } catch (e) {
    console.error('readAiConv', e);
    return { conversations: [] };
  }
}

function writeAiConv(data) {
  try {
    const list = (data && data.conversations) || [];
    const keepIds = new Set();
    for (const c of list) {
      if (!c || !c.id) continue;
      saveAiConversationToDb(c);
      keepIds.add(String(c.id));
    }
    // Remove rows pruned from the in-memory store (e.g. expired)
    const all = usersDb.prepare(`SELECT id FROM ai_conversations`).all() || [];
    for (const row of all) {
      if (!keepIds.has(String(row.id))) {
        deleteAiConversationFromDb(row.id);
      }
    }
  } catch (err) {
    console.error('writeAiConv', err);
  }
}

function pruneExpiredConversations(store) {
  const data = store || readAiConv();
  data.conversations = data.conversations || [];
  const before = data.conversations.length;
  data.conversations = data.conversations.filter(c => !isConversationExpired(c));
  if (data.conversations.length !== before) writeAiConv(data);
  return data;
}
function getActiveConversation(store, { conversationId, visitorId }) {
  const data = pruneExpiredConversations(store);
  let conv = null;
  if (conversationId) {
    conv = (data.conversations || []).find(c => c.id === conversationId);
    if (conv && isConversationExpired(conv)) conv = null;
  }
  if (!conv && visitorId) {
    conv = (data.conversations || []).find(c => c.visitorId === visitorId && c.status !== 'closed' && !isConversationExpired(c));
  }
  return { store: data, conv };
}

// ===================== SEMANTIC FOUNDATION =====================

function tokenize(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length > 2);
}

function normalize(text) {
  return String(text || '').toLowerCase().trim().replace(/[.!?]+$/g, '');
}

function extractEntities(text) {
  const lower = String(text || '').toLowerCase().trim();
  const isHowAreYou = /^(how are you|how's it going|how are things|how do you do|are you ok|are you okay)\b/i.test(lower) ||
    /\bhow are you\b/i.test(lower) && lower.split(/\s+/).length <= 6;
  return {
    wantsHuman: /\b(moderator|human|agent|support|real person|talk to someone|speak to|live chat|operator|representative)\b/.test(lower),
    isGreeting: /^(hi|hello|hey|greetings|good morning|good afternoon|good evening|howdy|what's up|sup|yo)\b/i.test(lower) && !isHowAreYou,
    isHowAreYou,
    isThanks: /\b(thanks|thank you|appreciate|grateful|cheers|thx)\b/i.test(lower),
    isGoodbye: /\b(bye|goodbye|see you|later|farewell|take care|catch you)\b/i.test(lower),
    isQuestion: /\b(what|how|when|where|why|who|which|can|could|would|will|is|are|does|do|should)\b/i.test(lower) || lower.includes('?'),
    wantsPricing: /\b(price|cost|fee|pricing|payment|pay|cheap|expensive|discount|promo|money|dollar)\b/i.test(lower),
    wantsContact: /\b(contact|email|phone|call|reach|address|location|visit|find us)\b/i.test(lower),
    wantsRegistration: /\b(register|sign up|enroll|join|apply|registration|form|signup|admission)\b/i.test(lower),
    urgency: /\b(urgent|asap|emergency|immediately|quick|fast|hurry|deadline|now|today)\b/i.test(lower),
    negative: /\b(not working|broken|error|problem|issue|complaint|bad|worst|terrible|angry|frustrated|disappointed|unhappy)\b/i.test(lower),
    comparison: /\b(compare|difference|versus|vs|better|best|or|between)\b/i.test(lower),
    quantity: /\b(many|much|number|count|how many|how much|limit|capacity|slot|space)\b/i.test(lower)
  };
}

// ===================== CONVERSATION CONTEXT ENGINE =====================

function buildContext(conv) {
  const messages = (conv?.messages || []).slice(-10);
  const context = {
    turnCount: messages.filter(m => m.role === 'user').length,
    lastTopic: null,
    mentionedEntities: new Set(),
    toldFacts: new Set(),
    userEmotion: 'neutral',
    pendingQuestion: null,
    lastQuestionType: 'general',
    knowledgeItemsUsed: new Set(),
    pronounReferents: []
  };

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const text = String(m.text || '');

    if (m.role === 'user') {
      if (/\b(thanks|thank|awesome|great|amazing|love|perfect|excellent)\b/i.test(text)) context.userEmotion = 'positive';
      else if (/\b(confused|lost|don't understand|unclear|what do you mean|huh)\b/i.test(text)) context.userEmotion = 'confused';
      else if (/\b(angry|frustrated|annoyed|terrible|awful|hate|worst|useless)\b/i.test(text)) context.userEmotion = 'frustrated';
      else if (/\b(urgent|asap|emergency|immediately|hurry)\b/i.test(text)) context.userEmotion = 'urgent';

      context.lastQuestionType = detectQuestionType(text);

      const entities = extractMentions(text);
      if (entities.length) {
        context.mentionedEntities = new Set([...context.mentionedEntities, ...entities]);
        context.pronounReferents = [...entities, ...context.pronounReferents].slice(0, 5);
      }
    } else if (m.role === 'assistant') {
      const facts = text.split(/[.!?]+/).map(s => normalize(s)).filter(s => s.length > 10);
      facts.forEach(f => context.toldFacts.add(f));
      const ourEntities = extractMentions(text);
      ourEntities.forEach(e => context.pronounReferents.unshift(e));
      context.pronounReferents = context.pronounReferents.slice(0, 5);
    }
  }

  return context;
}

function extractMentions(text) {
  const lower = text.toLowerCase();
  const mentions = [];
  const patterns = [
    /\b(registration|registering|signing up|enrollment)\b/i,
    /\b(classes|courses|programs|workshops|lessons)\b/i,
    /\b(portal|website|platform|site|form)\b/i,
    /\b(payment|fee|cost|price|money)\b/i,
    /\b(contact|email|phone|call|address)\b/i,
    /\b(deadline|schedule|date|time|duration)\b/i,
    /\b(exam|test|competition|assessment|certificate)\b/i,
    /\b(moderator|human|support|agent)\b/i
  ];
  for (const p of patterns) {
    const m = lower.match(p);
    if (m) mentions.push(m[1] || m[0]);
  }
  return [...new Set(mentions)];
}

function detectQuestionType(text) {
  const lower = text.toLowerCase().trim();
  if (/^(what|what's)\b/.test(lower)) return 'definition';
  if (/^how\b/.test(lower) || /\b(steps?|process|procedure|way to|guide)\b/i.test(lower)) return 'process';
  if (/^when\b/.test(lower) || /\b(deadline|date|time|schedule|duration|how long)\b/i.test(lower)) return 'time';
  if (/^where\b/.test(lower) || /\b(location|address|place|venue|find|reach)\b/i.test(lower)) return 'location';
  if (/^why\b/.test(lower) || /\b(reason|cause|because|purpose)\b/i.test(lower)) return 'reason';
  if (/^who\b/.test(lower) || /\b(person|contact|team|staff|instructor|teacher)\b/i.test(lower)) return 'person';
  if (/^(compare|difference|versus|vs|better|best|or)\b/i.test(lower)) return 'comparison';
  if (/\b(price|cost|fee|how much|payment|pay|pricing)\b/i.test(lower)) return 'pricing';
  if (/^(can|could|would|will|is|are|does|do|should)\b/.test(lower)) return 'confirmation';
  if (/\b(how many|number of|count|quantity|limit)\b/i.test(lower)) return 'quantity';
  return 'general';
}

// ===================== COREFERENCE RESOLUTION =====================

function resolveCoreference(question, context) {
  let resolved = question;
  const lower = question.toLowerCase();

  const isReferenceHeavy = /^\s*(what about|how about|and|what|how|when|where|why|who|is|are|does|do|can|could)\s+(it|that|this|they|them|those|the)\b/i.test(lower) ||
    /^\s*(it|that|this|they|them)\b/i.test(lower);

  if (!isReferenceHeavy && !/\b(it|that|this|they|them|those)\b/i.test(lower)) {
    return question;
  }

  const referent = context.pronounReferents[0] || context.lastTopic || 'that';

  if (context.lastQuestionType === 'pricing' && /\b(it|that|this)\b/i.test(lower)) {
    resolved = resolved.replace(/\b(it|that|this)\b/gi, 'the cost');
  } else if (context.lastQuestionType === 'time' && /\b(it|that|this)\b/i.test(lower)) {
    resolved = resolved.replace(/\b(it|that|this)\b/gi, 'the schedule');
  } else if (context.lastQuestionType === 'process' && /\b(it|that|this)\b/i.test(lower)) {
    resolved = resolved.replace(/\b(it|that|this)\b/gi, 'the process');
  } else if (context.lastQuestionType === 'location' && /\b(it|that|this)\b/gi.test(lower)) {
    resolved = resolved.replace(/\b(it|that|this)\b/gi, 'the location');
  } else if (referent) {
    resolved = resolved.replace(/\b(it|that|this)\b/gi, referent);
    resolved = resolved.replace(/\b(they|them|those)\b/gi, referent + 's');
  }

  return resolved;
}

// ===================== RETRIEVAL ENGINE =====================

/** Domain synonym boosts for olympiad / school platform questions */
const AI_QUERY_SYNONYMS = {
  fee: ['cost', 'price', 'payment', 'charge'],
  cost: ['fee', 'price', 'payment'],
  register: ['enroll', 'signup', 'sign up', 'join', 'apply'],
  enroll: ['register', 'signup', 'join'],
  class: ['course', 'lesson', 'session', 'live class'],
  teacher: ['staff', 'instructor', 'host', 'facilitator'],
  staff: ['teacher', 'instructor', 'host'],
  student: ['learner', 'pupil'],
  login: ['sign in', 'account', 'password'],
  message: ['chat', 'inbox', 'channel'],
  certificate: ['cert', 'report card', 'award'],
  follow: ['following', 'subscribe'],
  help: ['support', 'assist', 'moderator'],
  olympiad: ['noa', 'simcc', 'higher move', 'contest'],
  noa: ['nigeria olympiad academy', 'simcc', 'higher move']
};

function expandQueryTokens(tokens) {
  const out = new Set(tokens);
  for (const t of tokens) {
    const syns = AI_QUERY_SYNONYMS[t];
    if (syns) syns.forEach(s => out.add(s));
  }
  return [...out];
}

function rankKnowledge(question, knowledge, context) {
  const qTokens = tokenize(question);
  const expanded = expandQueryTokens(qTokens);
  const qLower = String(question || '').toLowerCase().trim();
  const scored = [];

  for (const item of knowledge || []) {
    const text = String(item.text || '');
    if (!text.trim()) continue;
    const textLower = text.toLowerCase();
    const textTokens = new Set(tokenize(text));
    const kw = (item.keywords || []).map(k => String(k).toLowerCase().trim()).filter(Boolean);
    let score = 0;

    // Exact keyword / phrase hits (strong)
    for (const k of kw) {
      if (k.length < 2) continue;
      if (qLower === k || qLower.includes(k)) score += 8;
      if (textLower.includes(k) && qTokens.some(t => k.includes(t))) score += 2;
    }

    // Token overlap with expansion
    for (const t of expanded) {
      if (t.length < 2) continue;
      if (textLower.includes(t)) score += textTokens.has(t) ? 2.5 : 1.5;
      if (kw.some(k => k === t || k.includes(t) || t.includes(k))) score += 3;
    }

    // Bigram / short phrase match
    for (let i = 0; i < qTokens.length - 1; i++) {
      const bi = qTokens[i] + ' ' + qTokens[i + 1];
      if (bi.length > 4 && textLower.includes(bi)) score += 6;
    }

    // Leading question words: reward definition-style knowledge
    if (/^\s*(what is|who is|what are|tell me about|about)\b/i.test(qLower)) {
      if (/\b(is|are|provides|offers|trains|partners)\b/i.test(textLower)) score += 2;
    }

    // Entity continuity from conversation
    if (context && context.mentionedEntities && context.mentionedEntities.size) {
      const itemEntities = extractMentions(text);
      const overlap = itemEntities.filter(e => context.mentionedEntities.has(e));
      score += overlap.length * 2.5;
    }

    // Mild penalty if already used, but not zero (follow-ups still need it)
    if (context && context.knowledgeItemsUsed && context.knowledgeItemsUsed.has(item.id)) {
      score *= 0.75;
    }

    // Taught questions + title are the strongest sign that this entry answers this question
    const aliasQs = Array.isArray(item.questions) ? item.questions : [];
    for (const aq of aliasQs) {
      const sim = aiTokenSimilarity(qTokens, tokenize(aq));
      if (sim >= 0.8) score += 22; else if (sim >= 0.55) score += 12 * sim + 4;
    }
    if (item.title) { const sim = aiTokenSimilarity(qTokens, tokenize(item.title)); if (sim >= 0.5) score += 6 * sim + 2; }
    if (score > 0 && (item.helpful || item.unhelpful)) score *= Math.max(0.7, Math.min(1.3, 1 + (Number(item.helpful || 0) - Number(item.unhelpful || 0)) * 0.04));

    if (score > 0) scored.push({ item, score: Math.round(score * 10) / 10 });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored;
}

// ===================== KNOWLEDGE ASSIMILATION ENGINE =====================

function extractMeaningUnits(text) {
  const raw = String(text || '');
  let units = raw.split(/[.!?]+/).map(s => s.trim()).filter(s => s.length > 5);

  const refined = [];
  for (const unit of units) {
    if (unit.length > 100 && (unit.includes(',') || unit.includes(';'))) {
      const clauses = unit.split(/[,;]+/).map(c => c.trim()).filter(c => c.length > 15 && /[a-z]{3,}/i.test(c));
      if (clauses.length >= 2) {
        refined.push(...clauses);
        continue;
      }
    }
    refined.push(unit);
  }
  return refined;
}

function comprehendUnit(unit) {
  const lower = unit.toLowerCase();

  let type = 'fact';
  if (/\b(must|need|required|necessary|have to|should)\b/i.test(lower)) type = 'requirement';
  if (/\b(can|may|able to|option|choice)\b/i.test(lower)) type = 'permission';
  if (/\b(will|going to|shall|expect)\b/i.test(lower)) type = 'prediction';
  if (/\b(before|after|during|when|once|until)\b/i.test(lower)) type = 'temporal';
  if (/\b(because|since|due to|reason|why)\b/i.test(lower)) type = 'causal';
  if (/\b(if|unless|provided that|assuming)\b/i.test(lower)) type = 'conditional';
  if (/\b(\$\d+|\d+\s*dollars?|cost|fee|price|payment)\b/i.test(lower)) type = 'financial';

  let core = unit
    .replace(/\b(please|kindly|simply|just|basically|actually|in fact|of course|note that|be advised that)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  const entities = [];
  const entityPatterns = [
    { regex: /\b(regist\w+|enroll\w+|sign\w+\s*up)\b/gi, type: 'action', canonical: 'registration' },
    { regex: /\b(class\w+|course\w+|program\w+|workshop\w+)\b/gi, type: 'subject', canonical: 'classes' },
    { regex: /\b(portal|website|platform|site|form)\b/gi, type: 'tool', canonical: 'portal' },
    { regex: /\b(payment|fee|cost|price|money|\$\d+)\b/gi, type: 'financial', canonical: 'payment' },
    { regex: /\b(email|phone|call|contact|address)\b/gi, type: 'contact', canonical: 'contact' },
    { regex: /\b(deadline|schedule|date|time|duration)\b/gi, type: 'temporal', canonical: 'schedule' },
    { regex: /\b(student\w+|learner\w+|participant\w+)\b/gi, type: 'actor', canonical: 'student' },
    { regex: /\b(confirm\w+|verif\w+|approv\w+)\b/gi, type: 'action', canonical: 'confirmation' }
  ];

  for (const ep of entityPatterns) {
    const matches = lower.match(ep.regex);
    if (matches) entities.push({ text: matches[0], type: ep.type, canonical: ep.canonical });
  }

  return { original: unit, core, type, entities: [...new Map(entities.map(e => [e.canonical, e])).values()] };
}

function assimilateKnowledge(rankedItems, questionType, context) {
  if (!rankedItems.length || rankedItems[0].score < 3) return null;

  const items = rankedItems.slice(0, 3).map(r => r.item);
  const allUnits = [];

  for (const item of items) {
    const units = extractMeaningUnits(item.text);
    for (const unit of units) {
      const understood = comprehendUnit(unit);
      allUnits.push({ ...understood, sourceId: item.id });
    }
  }

  const unique = [];
  const seen = new Set();
  for (const unit of allUnits) {
    const sig = tokenize(unit.core).sort().join(' ');
    if (!seen.has(sig)) {
      seen.add(sig);
      unique.push(unit);
    }
  }

  const typePriority = {
    process: ['requirement', 'permission', 'temporal'],
    definition: ['fact', 'permission'],
    time: ['temporal', 'requirement'],
    location: ['fact'],
    reason: ['causal', 'fact'],
    comparison: ['fact', 'permission'],
    pricing: ['financial', 'requirement'],
    confirmation: ['permission', 'requirement', 'fact'],
    quantity: ['fact', 'requirement'],
    general: ['fact', 'requirement', 'permission', 'temporal', 'financial', 'causal']
  };

  const priorities = typePriority[questionType] || typePriority.general;
  unique.sort((a, b) => {
    const aIdx = priorities.indexOf(a.type);
    const bIdx = priorities.indexOf(b.type);
    return (aIdx === -1 ? 99 : aIdx) - (bIdx === -1 ? 99 : bIdx);
  });

  const count = context && context.turnCount > 3 ? 3 : 2;
  const selected = unique.slice(0, count);

  return {
    units: selected,
    primaryTopic: selected[0]?.entities[0]?.canonical || 'this',
    questionType,
    sources: [...new Set(selected.map(u => u.sourceId))]
  };
}


/** Hard caps and style rules from database.json behaviorals */
function applyBehavioralsDirectives(reply, db, context) {
  let text = String(reply || '').trim();
  if (!text) return text;
  const directives = String((db && db.behaviorals) || '');
  const profile = parseBehavioralStyle(db);
  const lowerDir = directives.toLowerCase();

  // No emojis / no exclamation points (user behaviorals)
  if (/no emoji|don't use emoji|no emojis/i.test(directives) || /no exclamation/i.test(directives)) {
    text = text.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '');
    text = text.replace(/!+/g, '.');
  }

  // Sentence cap: 2–5 short sentences
  if (false) { // no length caps: the answer is as long as the facts need
    const parts = text.split(/(?<=[.!?])\s+/).filter(Boolean);
    if (parts.length > 5) text = parts.slice(0, 5).join(' ');
  }

  // Strict ~20 word limit when behaviorals require it
  const want20 = false;
  if (want20) {
    const words = text.split(/\s+/).filter(Boolean);
    if (words.length > 22) {
      text = words.slice(0, 20).join(' ');
      if (!/[.？?]$/.test(text)) text += '.';
    }
  }

  if (/do not claim to be human|never claim to be human|not a human/i.test(directives)) {
    text = text.replace(/\b(as a human|I am a real person|I'm a real person)\b/gi, 'as NOA');
  }

  if (/only state facts|never invent|trained knowledge|don't pretend/i.test(directives)) {
    text = text.replace(/\b(guaranteed|100%\s*sure)\b/gi, 'as recorded');
  }

  // Strip repeated queue / moderator nagging after first mention in thread
  if (context && context.toldFacts) {
    const nag = /moderator queue|in the queue|moderator will reply|hit that moderator|moderator button/i;
    if (nag.test(text)) {
      const alreadyNagged = [...(context.toldFacts || [])].some(f => /moderator|queue|handoff/i.test(f));
      if (alreadyNagged || (context.turnCount || 0) > 2) {
        text = text.replace(/\s*(You're in the moderator queue[^.]*\.|A moderator will reply[^.]*\.|Wanna talk to a human[^.]*\.|Need a moderator[^.]*\.|If you need personalized assistance[^.]*\.)/gi, '');
      }
    }
  }

  text = text.replace(/\s+/g, ' ').trim();
  if (text && !/[.？?]$/.test(text)) text += '.';
  return text;
}

function sentenceKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function dedupeAgainstHistory(reply, context) {
  const text = String(reply || '').trim();
  if (!text) return text;
  const hist = [];
  try {
    const msgs = (context && context.messages) || [];
    for (const m of msgs) {
      if (m.role === 'assistant' || m.role === 'ai' || m.role === 'bot') {
        String(m.text || m.body || '').split(/(?<=[.!?])\s+/).forEach(p => {
          const k = sentenceKey(p);
          if (k.length > 12) hist.push(k);
        });
      }
    }
    if (context && Array.isArray(context.recentAssistantSentences)) {
      context.recentAssistantSentences.forEach(k => hist.push(k));
    }
  } catch (e) {}

  const parts = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  const kept = [];
  const seen = new Set(hist);
  for (const p of parts) {
    const k = sentenceKey(p);
    if (k.length > 12 && seen.has(k)) continue;
    if (k.length > 12) seen.add(k);
    kept.push(p);
  }
  let out = kept.join(' ').trim() || text;
  // Also avoid consecutive identical sentences inside this reply
  const final = [];
  let prev = '';
  for (const p of out.split(/(?<=[.!?])\s+/).filter(Boolean)) {
    const k = sentenceKey(p);
    if (k && k === prev) continue;
    final.push(p);
    prev = k;
  }
  out = final.join(' ').trim();
  if (context) {
    context.recentAssistantSentences = context.recentAssistantSentences || [];
    final.forEach(p => {
      const k = sentenceKey(p);
      if (k.length > 12) context.recentAssistantSentences.push(k);
    });
    if (context.recentAssistantSentences.length > 40) {
      context.recentAssistantSentences = context.recentAssistantSentences.slice(-40);
    }
  }
  return out;
}


// ===================== BEHAVIORAL PROFILE ENGINE =====================
// ENHANCED: reads structured `db.behavior` first; falls back to parsing `db.behaviorals` text.

function parseBehavioralStyle(db) {
  // If the database has a structured behavior object, use it directly.
  if (db && db.behavior && typeof db.behavior === 'object') {
    const b = db.behavior;
    return {
      register: b.register || 'neutral',
      tone: b.tone || 'neutral',
      energy: b.energy || 'moderate',
      empathy: b.empathy || 'standard',
      verbosity: b.verbosity || 'normal',
      confidence: b.confidence || 'assured',
      vocabulary: b.vocabulary || 'standard',
      punctuation: b.punctuation || 'standard',
      personality: Array.isArray(b.personality) ? b.personality :
        (typeof b.personality === 'string' ? [b.personality] : [])
    };
  }

  // Otherwise, parse the behaviorals text string as before.
  const style = String((db && db.behaviorals) || '').toLowerCase();
  return {
    register: style.includes('formal') || style.includes('professional') ? 'formal' : style.includes('casual') || style.includes('informal') ? 'casual' : 'neutral',
    tone: style.includes('warm') || style.includes('friendly') ? 'warm' : style.includes('cold') || style.includes('clinical') ? 'cold' : 'neutral',
    energy: style.includes('enthusiastic') || style.includes('energetic') || style.includes('excited') ? 'high' : style.includes('calm') || style.includes('mellow') ? 'low' : 'moderate',
    empathy: style.includes('empathetic') || style.includes('caring') || style.includes('understanding') ? 'high' : 'standard',
    verbosity: style.includes('concise') || style.includes('brief') || style.includes('short') ? 'concise' : style.includes('detailed') || style.includes('thorough') || style.includes('verbose') ? 'verbose' : 'normal',
    confidence: style.includes('tentative') || style.includes('hesitant') ? 'tentative' : style.includes('authoritative') || style.includes('expert') ? 'authoritative' : 'assured',
    vocabulary: style.includes('simple') || style.includes('plain') ? 'simple' : style.includes('rich') || style.includes('sophisticated') ? 'rich' : style.includes('technical') ? 'technical' : 'standard',
    punctuation: style.includes('expressive') || style.includes('emotional') ? 'expressive' : 'standard',
    personality: ['playful', 'witty', 'serious', 'scholarly', 'mentor', 'coach', 'cheerful', 'patient'].filter(p => style.includes(p))
  };
}

// ===================== DISCOURSE PLANNING =====================

function planDiscourse(assimilation, profile, context) {
  if (!assimilation) return null;

  const plan = {
    segments: [],
    tone: profile.tone,
    energy: profile.energy,
    empathy: profile.empathy,
    register: profile.register
  };

  const { units, questionType } = assimilation;

  if (context.turnCount <= 1) {
    plan.segments.push({ type: 'opening', content: 'greeting_contextual' });
  } else if (context.userEmotion === 'confused') {
    plan.segments.push({ type: 'opening', content: 'clarification_support' });
  } else if (context.userEmotion === 'frustrated') {
    plan.segments.push({ type: 'opening', content: 'empathy_acknowledgment' });
  } else if (context.userEmotion === 'urgent') {
    plan.segments.push({ type: 'opening', content: 'urgency_recognition' });
  }

  if (questionType === 'process') {
    plan.segments.push({ type: 'content', style: 'steps', units });
  } else if (questionType === 'definition') {
    plan.segments.push({ type: 'content', style: 'explanation', units });
  } else if (questionType === 'comparison') {
    plan.segments.push({ type: 'content', style: 'contrast', units });
  } else if (questionType === 'pricing') {
    plan.segments.push({ type: 'content', style: 'financial', units });
  } else {
    plan.segments.push({ type: 'content', style: 'narrative', units });
  }

  if (context.userEmotion !== 'frustrated' && context.userEmotion !== 'urgent') {
    plan.segments.push({ type: 'closing', content: 'offer_more_help' });
  }

  return plan;
}

// ===================== NATURAL LANGUAGE GENERATOR =====================

const VOCABULARY_BANKS = {
  formal: {
    openers: ['With regard to', 'Regarding', 'In relation to', 'Concerning', 'Pertaining to'],
    transitions: ['Furthermore,', 'Subsequently,', 'In addition,', 'Moreover,', 'It is also worth noting that'],
    closers: ['Should you require further clarification, please do not hesitate to inquire.', 'I remain available for any additional questions.', 'Please reach out should you need further assistance.'],
    hedges: ['It appears that', 'One may find that', 'It is suggested that'],
    actors: { student: 'the student', registration: 'the registration process', classes: 'the courses', portal: 'the online portal', payment: 'the remittance' }
  },
  casual: {
    openers: ['So,', 'Well,', 'Okay,', 'Alright,', 'Here\'s the thing —'],
    transitions: ['Also,', 'Plus,', 'And another thing,', 'Oh, and', 'By the way,'],
    closers: ['Let me know if you need anything else!', 'Hit me up if you\'re stuck.', 'Holler if you need more help.'],
    hedges: ['It seems like', 'Looks like', 'Sounds like'],
    actors: { student: 'you', registration: 'signing up', classes: 'the classes', portal: 'the website', payment: 'the fee' }
  },
  neutral: {
    openers: ['Regarding', 'About', 'For', 'On'],
    transitions: ['Additionally,', 'Also,', 'Plus,', 'Moreover,'],
    closers: ['Let me know if you have other questions.', 'Feel free to ask if you need more info.', 'I\'m here if you need anything else.'],
    hedges: ['It seems that', 'It looks like'],
    actors: { student: 'students', registration: 'registration', classes: 'classes', portal: 'the portal', payment: 'payment' }
  }
};

const DISCOURSE_MARKERS = {
  requirement: ['You\'ll need to', 'Make sure you', 'Don\'t forget to', 'It\'s important that you', 'Ensure you'],
  permission: ['You can', 'You\'re able to', 'Feel free to', 'You have the option to', 'It\'s possible to'],
  temporal: ['Before that,', 'Afterwards,', 'Once that\'s done,', 'Next,', 'Then,', 'Finally,'],
  causal: ['That\'s because', 'The reason is', 'This is due to', 'It works this way —'],
  financial: ['The cost is', 'You\'ll pay', 'The fee comes to', 'Pricing is set at'],
  conditional: ['If so,', 'In that case,', 'Should that apply,'],
  prediction: ['You can expect', 'You\'ll receive', 'It will', 'The outcome should be']
};

function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function realizeUnit(unit, profile, index, total, usedPhrases) {
  const bank = VOCABULARY_BANKS[profile.register] || VOCABULARY_BANKS.neutral;
  let text = unit.core;

  const synonymMap = {
    'register': ['sign up', 'enroll', 'join', 'get enrolled'],
    'enroll': ['register', 'sign up', 'join'],
    'sign up': ['register', 'enroll', 'apply'],
    'apply': ['submit an application', 'send in a request', 'put in for'],
    'visit': ['go to', 'head to', 'access', 'check out'],
    'fill out': ['complete', 'enter details in', 'provide information for'],
    'complete': ['finish', 'finalize', 'wrap up'],
    'pay': ['make payment', 'cover the fee', 'settle the cost'],
    'contact': ['reach out to', 'get in touch with', 'connect with'],
    'call': ['phone', 'dial'],
    'email': ['send an email to', 'reach by email'],
    'submit': ['send in', 'turn in', 'hand in'],
    'confirm': ['verify', 'validate', 'make sure'],
    'receive': ['get', 'obtain', 'be given'],
    'need': ['require', 'must have', 'will need'],
    'must': ['need to', 'have to', 'are required to'],
    'can': ['are able to', 'may', 'have the option to'],
    'help': ['assist', 'support', 'guide'],
    'provide': ['offer', 'give', 'make available'],
    'include': ['cover', 'contain', 'feature'],
    'allow': ['let', 'enable', 'permit'],
    'teach': ['instruct', 'educate', 'train'],
    'learn': ['study', 'pick up', 'get trained in'],
    'start': ['begin', 'kick off', 'get started'],
    'begin': ['start', 'commence'],
    'end': ['finish', 'conclude', 'wrap up'],
    'check': ['look at', 'review', 'verify'],
    'download': ['get', 'grab', 'save'],
    'student': ['learner', 'participant', 'candidate'],
    'teacher': ['instructor', 'educator', 'tutor'],
    'class': ['course', 'program', 'session'],
    'course': ['class', 'program', 'training'],
    'portal': ['website', 'platform', 'site'],
    'website': ['site', 'portal', 'platform'],
    'form': ['application', 'document'],
    'payment': ['fee settlement', 'transaction'],
    'fee': ['cost', 'charge', 'price'],
    'price': ['cost', 'fee', 'rate'],
    'cost': ['price', 'fee', 'expense'],
    'email': ['electronic mail', 'message'],
    'phone': ['telephone', 'mobile'],
    'address': ['location', 'venue', 'place'],
    'deadline': ['due date', 'cutoff', 'closing date'],
    'schedule': ['timetable', 'calendar'],
    'confirmation': ['verification', 'acknowledgment'],
    'certificate': ['credential', 'certification'],
    'result': ['outcome', 'score'],
    'account': ['profile', 'membership'],
    'password': ['login credential', 'access code'],
    'online': ['on the web', 'digitally', 'virtually'],
    'required': ['necessary', 'needed', 'mandatory'],
    'necessary': ['required', 'needed'],
    'important': ['crucial', 'essential', 'key'],
    'easy': ['simple', 'straightforward'],
    'difficult': ['challenging', 'hard', 'complex'],
    'available': ['accessible', 'on hand', 'ready'],
    'free': ['at no cost', 'complimentary'],
    'quick': ['fast', 'rapid', 'swift'],
    'detailed': ['thorough', 'comprehensive'],
    'new': ['fresh', 'recent'],
    'old': ['previous', 'past'],
    'first': ['initial', 'starting'],
    'next': ['subsequent', 'following'],
    'last': ['final', 'closing'],
    'before': ['prior to', 'ahead of'],
    'after': ['following', 'once'],
    'during': ['throughout', 'in the course of'],
    'through': ['via', 'by way of']
  };

  const words = text.split(/\b/);
  text = words.map(word => {
    const wLower = word.toLowerCase();
    const alts = synonymMap[wLower];
    if (!alts) return word;
    const fresh = alts.find(a => !usedPhrases.has(a.toLowerCase())) || alts[Math.floor(Math.random() * alts.length)];
    usedPhrases.add(fresh.toLowerCase());
    return word[0] === word[0].toUpperCase() ? fresh.charAt(0).toUpperCase() + fresh.slice(1) : fresh;
  }).join('');

  const markers = DISCOURSE_MARKERS[unit.type];
  if (markers && index > 0) {
    const marker = markers[index % markers.length];
    text = `${marker} ${text.charAt(0).toLowerCase() + text.slice(1)}`;
  } else if (index === 0 && unit.type === 'requirement') {
    const reqStarters = profile.register === 'formal'
      ? ['It is required that ', 'Please note that ', 'Be advised that ']
      : ['Just so you know, ', 'Heads up — ', 'Important: '];
    text = reqStarters[Date.now() % reqStarters.length] + text.charAt(0).toLowerCase() + text.slice(1);
  }

  const passiveMatch = text.match(/\b(is|are|was|were)\s+(\w+ed)\s+(by|to|for|with)\b/i);
  if (passiveMatch && Math.random() > 0.6) {
    text = text.replace(new RegExp(`\\b${passiveMatch[1]}\\s+${passiveMatch[2]}\\b`, 'i'), passiveMatch[2]);
  }

  if (profile.register === 'formal') {
    text = text.replace(/\b(don't|can't|won't|shouldn't|couldn't|wouldn't|isn't|aren't|haven't|hasn't|it's|that's|here's|there's|what's|let's)\b/gi, m => ({
      "don't": 'do not', "can't": 'cannot', "won't": 'will not', "shouldn't": 'should not',
      "couldn't": 'could not', "wouldn't": 'would not', "isn't": 'is not', "aren't": 'are not',
      "haven't": 'have not', "hasn't": 'has not', "it's": 'it is', "that's": 'that is',
      "here's": 'here is', "there's": 'there is', "what's": 'what is', "let's": 'let us'
    })[m.toLowerCase()] || m);
  } else if (profile.register === 'casual') {
    text = text.replace(/\b(utilize|assist|inquire|purchase|obtain|require|regarding|therefore|however|furthermore|moreover)\b/gi, m => ({
      'utilize': 'use', 'assist': 'help', 'inquire': 'ask', 'purchase': 'buy', 'obtain': 'get',
      'require': 'need', 'regarding': 'about', 'therefore': 'so', 'however': 'but',
      'furthermore': 'also', 'moreover': 'plus'
    })[m.toLowerCase()] || m);
  }

  if (profile.vocabulary === 'simple') {
    const simpleMap = { 'utilize': 'use', 'assist': 'help', 'inquire': 'ask', 'purchase': 'buy', 'obtain': 'get', 'require': 'need', 'sufficient': 'enough', 'additional': 'more', 'approximately': 'about', 'comprehensive': 'complete', 'demonstrate': 'show' };
    for (const [k, v] of Object.entries(simpleMap)) {
      text = text.replace(new RegExp(`\\b${k}\\b`, 'gi'), v);
    }
  } else if (profile.vocabulary === 'rich') {
    const richMap = { 'use': 'utilize', 'help': 'assist', 'ask': 'inquire', 'buy': 'purchase', 'get': 'obtain', 'need': 'require', 'enough': 'sufficient', 'more': 'additional', 'about': 'regarding', 'complete': 'comprehensive', 'show': 'demonstrate' };
    for (const [k, v] of Object.entries(richMap)) {
      text = text.replace(new RegExp(`\\b${k}\\b`, 'gi'), v);
    }
  }

  text = text.trim();
  if (!/[.!?]$/.test(text)) text += '.';
  text = text.charAt(0).toUpperCase() + text.slice(1);

  return text;
}

function generateFromPlan(plan, profile, context) {
  const bank = VOCABULARY_BANKS[profile.register] || VOCABULARY_BANKS.neutral;
  const usedPhrases = new Set();
  const parts = [];

  for (const segment of plan.segments) {
    if (segment.type === 'opening') {
      if (segment.content === 'greeting_contextual') {
        if (profile.energy === 'high') {
          parts.push(pickRandom(['Hey! Great to hear from you.', 'Hi there! Excited to help out.', 'Hello! Ready when you are.']));
        } else if (profile.register === 'formal') {
          parts.push(pickRandom(['Thank you for reaching out.', 'I appreciate your inquiry.', 'Welcome. I shall assist you.']));
        } else {
          parts.push(pickRandom(['Hey! How can I help?', 'Hi there! What do you need?', 'Hello! I\'m here to help.']));
        }
      } else if (segment.content === 'clarification_support') {
        parts.push(pickRandom([
          'No worries, let me break this down more clearly.',
          'I can see how that might be confusing — let me explain.',
          'Totally get it. Let me make this clearer.'
        ]));
      } else if (segment.content === 'empathy_acknowledgment') {
        parts.push(pickRandom([
          'I completely understand your frustration, and I\'m here to help fix this.',
          'I hear you, and I want to make sure we get this sorted out properly.',
          'That sounds really frustrating. Let me help you with that right away.'
        ]));
      } else if (segment.content === 'urgency_recognition') {
        parts.push(pickRandom([
          'I understand this is time-sensitive, so I\'ll get straight to the point.',
          'Got it — let me give you the quickest answer possible.',
          'Understood. Here\'s what you need to know immediately.'
        ]));
      }
    }

    else if (segment.type === 'content') {
      const units = segment.units || [];
      const style = segment.style;

      if (style === 'steps' && units.length >= 2) {
        if (profile.register === 'formal' || context.userEmotion === 'confused') {
          parts.push('Here is the procedure:');
          units.forEach((u, i) => {
            const stepNum = ['First,', 'Second,', 'Third,', 'Finally,'][i] || 'Next,';
            parts.push(`${stepNum} ${realizeUnit(u, profile, i, units.length, usedPhrases).replace(/^[A-Z][a-z]+\s*,\s*/i, '')}`);
          });
        } else {
          const opener = pickRandom(bank.openers);
          parts.push(`${opener} ${realizeUnit(units[0], profile, 0, units.length, usedPhrases)}`);
          for (let i = 1; i < units.length; i++) {
            const transition = pickRandom(bank.transitions);
            parts.push(`${transition} ${realizeUnit(units[i], profile, i, units.length, usedPhrases)}`);
          }
        }
      } else if (style === 'contrast' && units.length >= 2) {
        parts.push(realizeUnit(units[0], profile, 0, units.length, usedPhrases));
        parts.push(`On the other hand, ${realizeUnit(units[1], profile, 1, units.length, usedPhrases).replace(/^[A-Z]/, c => c.toLowerCase())}`);
        if (units[2]) {
          parts.push(`Ultimately, ${realizeUnit(units[2], profile, 2, units.length, usedPhrases).replace(/^[A-Z]/, c => c.toLowerCase())}`);
        }
      } else {
        const opener = pickRandom(bank.openers);
        const firstUnit = realizeUnit(units[0], profile, 0, units.length, usedPhrases);

        if (profile.register === 'casual' && Math.random() > 0.5) {
          parts.push(`${opener} ${firstUnit}`);
        } else {
          parts.push(firstUnit);
        }

        for (let i = 1; i < units.length; i++) {
          if (Math.random() > 0.3) {
            const transition = pickRandom(bank.transitions);
            parts.push(`${transition} ${realizeUnit(units[i], profile, i, units.length, usedPhrases)}`);
          } else {
            parts.push(realizeUnit(units[i], profile, i, units.length, usedPhrases));
          }
        }
      }
    }

    else if (segment.type === 'closing') {
      if (segment.content === 'offer_more_help') {
        parts.push(pickRandom(bank.closers));
      }
    }
  }

  let text = parts.join(' ');
  text = text.replace(/\s+/g, ' ').trim();

  if (profile.personality.includes('playful') && context.userEmotion !== 'frustrated') {
    if (!text.endsWith('!') && !text.endsWith('?')) text += ' 😊';
  }
  if ((profile.personality.includes('mentor') || profile.personality.includes('coach')) && context.userEmotion !== 'frustrated') {
    if (!/got this|you can do/i.test(text)) text += " You've got this!";
  }

  return text;
}

// ===================== SOCIAL INTENT HANDLERS =====================

const SOCIAL_RESPONSES = {
  greeting: {
    formal: ['Welcome to SIMCC. How may I be of assistance today?', 'Good day. I am your NOA Assistant, ready to provide information.', 'Hello. I would be delighted to help you with any inquiries.'],
    casual: ['Hey there! Welcome to SIMCC! What\'s up?', 'Hi! Awesome to see you here. What can I do for you?', 'Hello! I\'m your assistant — hit me with your questions!'],
    neutral: ['Hello! I am the NOA Assistant. How can I help?', 'Hi there! I can help with SIMCC info. What do you need?', 'Welcome! I\'m here to answer your questions.']
  },
  thanks: {
    formal: ['You are most welcome. It is my pleasure to assist.', 'I am glad I could be of service.', 'Thank you for your courtesy. I remain at your disposal.'],
    casual: ['You got it! Anytime.', 'No worries! Happy to help.', 'Anytime! That\'s what I\'m here for.'],
    neutral: ['You are welcome!', 'Happy to help!', 'Glad I could assist.']
  },
  goodbye: {
    formal: ['Thank you for your time. Please return should you need further assistance.', 'Farewell. We hope to be of service again.', 'Goodbye, and wishing you every success.'],
    casual: ['Take care! Come back anytime.', 'See ya! Good luck!', 'Bye for now!'],
    neutral: ['Goodbye! Chat again anytime.', 'Take care!', 'See you later!']
  },
  lowConfidence: {
    formal: ['I do not have sufficient information on that matter. A moderator would provide the most accurate guidance. Please share your contact details, and I shall arrange that for you.', 'That inquiry extends beyond my current knowledge. I recommend consulting with a moderator. Kindly provide your name, email, and phone number above.', 'I am unable to furnish a complete answer. Would you prefer to speak with a moderator? Please confirm your contact information.'],
    casual: ['Hmm, I don\'t have the full scoop on that. A moderator would know way more — want me to hook you up? Just drop your details above.', 'That\'s a solid question, but I\'m drawing a blank. A real person could help better! Fill in your contact info and I\'ll ping them.', 'I wish I knew that off the top of my head, but I don\'t. A moderator totally would though! Share your details above.'],
    neutral: ['I don\'t have that information yet. A moderator can help. Please share your contact details.', 'That question is beyond my current knowledge. I can connect you with a moderator.', 'I\'m not equipped to answer that fully. Want me to bring in a moderator?']
  },
  handoff: {
    formal: [' I have escalated this to a moderator. Please ensure your contact details are complete.', ' A moderator has been notified. Kindly confirm your information so they may reach you.', ' This is being handled by our team. Please verify your contact details.'],
    casual: [' I\'ve sent this to a moderator. Make sure your info is filled in!', ' A real person is on the way! Drop your details above.', ' Moderator notified! Fill in your contact info.'],
    neutral: [' I\'ve notified a moderator. Please confirm your details above.', ' A moderator will be in touch. Make sure your info is provided.', ' This has been escalated. Please share your contact information.']
  }
};

// ===================== MAIN REPLY BUILDER =====================

/**
 * Build a grounded reply from ranked knowledge units.
 * Prefers accurate original wording over aggressive synonym rewriting.
 */
function composeGroundedAnswer(ranked, qType, profile, context, question, db) {
  if (!ranked || !ranked.length || ranked[0].score < 2.5) return null;
  if (!aiHasGrounding(question, ranked[0].item) && !(Array.isArray(ranked[0].item.questions) && ranked[0].item.questions.some(q => aiTokenSimilarity(tokenize(question), tokenize(q)) >= 0.6))) return null;
  // Every fact in the best-matching entries that bears on the question - nothing is cut for length
  const top = ranked.slice(0, 3).filter((r, i) => i === 0 || r.score >= ranked[0].score * 0.4);
  const qTokens = new Set(expandQueryTokens(tokenize(question)).map(aiStem));
  const picked = [];
  const seen = new Set();
  top.filter((r, i) => i === 0 || aiHasGrounding(question, r.item)).forEach((r, ri) => {
    const units = aiSplitFacts(r.item.text).map(u => (/[.!?]["')\]]*$/.test(u) ? u : u + '.'));
    const scored = units.map((u, idx) => {
      let s = 0;
      tokenize(u).forEach(t => { if (qTokens.has(aiStem(t))) s += 1; });
      return { u, idx, s };
    });
    const complete = units.length <= 7;                      // short entry: give the whole fact set
    let chosen = complete ? scored : scored.filter((x, i) => x.s > 0 || i === 0);
    chosen = chosen.slice(0, ri === 0 ? 12 : 6).sort((a, b) => a.idx - b.idx);
    chosen.forEach(({ u }) => {
      const key = sentenceKey(u);
      if (seen.has(key) || key.length < 8) return;
      seen.add(key);
      picked.push(u.replace(/\s+/g, ' ').trim());
    });
  });
  if (!picked.length) {
    const raw = String(top[0].item.text || '').trim();
    if (!raw) return null;
    picked.push(raw);
  }
  return polishAiEnglish(picked.join(' '));
}

function buildAiReply(question, db, conv) {
  const context = buildContext(conv);
  const resolvedQuestion = resolveCoreference(question, context);
  const entities = extractEntities(resolvedQuestion);
  const qType = detectQuestionType(resolvedQuestion);
  const profile = parseBehavioralStyle(db);
  const directives = String((db && db.behaviorals) || '');

  // How are you — fixed short replies from behaviorals
  if (entities.isHowAreYou) {
    const opts = [
      "I'm doing very well, thank you for asking. How are you today? I'm here to help with " + aiTopicsPhrase(db) + ".",
      "I'm doing great, thank you. I hope you are well too. What would you like to know about " + aiTopicsPhrase(db) + "?"
    ];
    return { reply: polishAiEnglish(pickRandom(opts)), confidence: 10, matched: [] };
  }

  if (entities.isGreeting) {
    const returning = (context.turnCount || 0) > 0 || (conv && (conv.messages || []).length > 0);
    let greet;
    if (returning) {
      greet = 'Welcome back! It is good to see you again. What else would you like to know today?';
    } else {
      greet = "Hello, and welcome! I'm NOA, your virtual assistant. I can help you with " + aiTopicsPhrase(db) + ". What would you like to know?";
    }
    return { reply: applyBehavioralsDirectives(greet, db, context), confidence: 10, matched: [] };
  }
  if (entities.isThanks) {
    // Prefer knowledge match for "you're welcome" if trained
    const thanksHit = rankKnowledge('thank you welcome moderator', db.knowledge, context);
    if (thanksHit.length && /welcome/i.test(String(thanksHit[0].item.text || ''))) {
      let t = String(thanksHit[0].item.text).split(/(?<=[.!?])\s+/)[0];
      return { reply: applyBehavioralsDirectives(t, db, context), confidence: thanksHit[0].score, matched: [{ id: thanksHit[0].item.id, score: thanksHit[0].score }] };
    }
    return { reply: applyBehavioralsDirectives("You're very welcome. I'm glad I could help. If you have any other questions, please feel free to ask.", db, context), confidence: 10, matched: [] };
  }
  if (entities.isGoodbye) {
    return { reply: applyBehavioralsDirectives('Thank you for chatting with me. Goodbye, and keep pursuing excellence on the Higher Move.', db, context), confidence: 10, matched: [] };
  }

  const ranked = rankKnowledge(resolvedQuestion, db.knowledge, context);
  const minScore = 2.5;
  const strong = ranked.length && ranked[0].score >= minScore;

  let reply = '';
  if (strong) {
    // Answers come only from facts in the knowledge base (no word-swapping paraphrase, no unrelated filler)
    reply = composeGroundedAnswer(ranked, qType, profile, context, resolvedQuestion, db) || '';
    if (reply) ranked.slice(0, 3).forEach(r => context.knowledgeItemsUsed.add(r.item.id));
  }

  if (!reply) {
    const low = "I'm sorry, I don't have that information in my knowledge base yet, and I would rather not guess. I have noted your question so that it can be answered properly. If you would like a member of our team to help you directly, please share your name, email address and phone number above, and a moderator will contact you.";
    return {
      reply: applyBehavioralsDirectives(low, db, context),
      confidence: 0,
      matched: ranked.slice(0, 3).map(r => ({ id: r.item.id, score: r.score }))
    };
  }

  reply = applyBehavioralsDirectives(reply, db, context);
  reply = dedupeAgainstHistory(reply, context);

  // Handoff only when explicitly requested — no repeated queue nags
  if (entities.wantsHuman) {
    const hand = ' I have also notified a moderator. Please add your name, email address and phone number above so that they can contact you.';
    if (!/moderator|notified/i.test(reply)) reply = (reply + hand).trim();
    reply = applyBehavioralsDirectives(reply, db, context);
  }

  reply = polishAiEnglish(String(reply || '').replace(/\s+/g, ' ').trim());

  return {
    reply,
    confidence: ranked[0]?.score || 0,
    matched: ranked.slice(0, 3).map(r => ({ id: r.item.id, score: r.score }))
  };
}

function summarizeConversation(messages) {
  const msgs = messages || [];
  if (!msgs.length) return 'Empty conversation.';

  const userMsgs = msgs.filter(m => m.role === 'user').map(m => String(m.text || '').trim()).filter(Boolean);
  const aiMsgs = msgs.filter(m => m.role === 'assistant' || m.role === 'ai').map(m => String(m.text || '').trim()).filter(Boolean);
  const modMsgs = msgs.filter(m => m.role === 'moderator');

  // Topic keywords from user questions
  const topicCounts = {};
  const stop = new Set(['the', 'a', 'an', 'is', 'are', 'was', 'were', 'what', 'how', 'when', 'where', 'why', 'who', 'do', 'does', 'did', 'can', 'could', 'would', 'should', 'i', 'you', 'we', 'they', 'my', 'your', 'please', 'help', 'me', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'with']);
  for (const u of userMsgs) {
    for (const t of tokenize(u)) {
      if (t.length < 3 || stop.has(t)) continue;
      topicCounts[t] = (topicCounts[t] || 0) + 1;
    }
  }
  const topics = Object.keys(topicCounts)
    .sort((a, b) => topicCounts[b] - topicCounts[a])
    .slice(0, 6);

  const wantsHuman = userMsgs.some(u =>
    /\b(human|moderator|agent|real person|talk to someone|speak to)\b/i.test(u)
  );

  const lastUser = userMsgs[userMsgs.length - 1] || '';
  const lastAi = aiMsgs[aiMsgs.length - 1] || '';

  const parts = [];
  parts.push('Turns: ' + msgs.length + ' (' + userMsgs.length + ' user · ' + aiMsgs.length + ' AI' +
    (modMsgs.length ? ' · ' + modMsgs.length + ' mod' : '') + ').');
  if (topics.length) parts.push('Topics: ' + topics.join(', ') + '.');
  if (lastUser) parts.push('Latest user: ' + lastUser.slice(0, 140) + (lastUser.length > 140 ? '…' : ''));
  if (lastAi) parts.push('Latest AI: ' + lastAi.slice(0, 140) + (lastAi.length > 140 ? '…' : ''));
  if (wantsHuman) parts.push('User requested a human/moderator.');

  // Compact transcript tail for moderators
  const tail = msgs.slice(-6).map(m => {
    const who = m.role === 'user' ? 'U' : (m.role === 'moderator' ? 'M' : 'AI');
    return who + ': ' + String(m.text || '').replace(/\s+/g, ' ').slice(0, 90);
  }).join(' | ');
  if (tail) parts.push('Recent: ' + tail);

  return parts.join('\n').slice(0, 1400);
}

// ===================== AUTH MIDDLEWARE =====================

function requireAdminOrMod(req, res) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) { res.status(401).json({ msg: 'Login required' }); return null; }
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const role = String(decoded.role || '').toLowerCase();
    if (role === 'super_admin' || role === 'admin' || role === 'moderator' || decoded.type === 'admin') return decoded;
    res.status(403).json({ msg: 'Admins and moderators only' });
    return null;
  } catch (e) {
    res.status(401).json({ msg: 'Invalid token' });
    return null;
  }
}

function requireSuperAdminOnly(req, res) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) { res.status(401).json({ msg: 'Login required' }); return null; }
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.role === 'super_admin') return decoded;
    res.status(403).json({ msg: 'Only super administrators can train the AI' });
    return null;
  } catch (e) {
    res.status(401).json({ msg: 'Invalid token' });
    return null;
  }
}

// ===================== ADMIN ENDPOINTS =====================

app.get('/api/ai/database', (req, res) => {
  if (!requireSuperAdminOnly(req, res)) return;
  return res.json(readAiDb());
});

app.post('/api/ai/train', (req, res) => {
  if (!requireSuperAdminOnly(req, res)) return;
  try {
    const { text, keywords, title, category, questions } = req.body || {};
    const body = String(text || '').trim();
    if (!body || body.length < 8) return res.status(400).json({ msg: 'Training text must be at least 8 characters' });
    const db = readAiDb();
    db.knowledge = db.knowledge || [];
    const id = Date.now();
    const autoKw = tokenize(body).slice(0, 12);
    const extra = Array.isArray(keywords) ? keywords : String(keywords || '').split(',').map(s => s.trim()).filter(Boolean);
    const qList = (Array.isArray(questions) ? questions : String(questions || '').split('\n')).map(s => String(s).trim()).filter(Boolean).slice(0, 20);
    db.knowledge.push({ id, text: body, title: String(title || '').trim().slice(0, 140), category: String(category || '').trim().slice(0, 40), questions: qList, keywords: [...new Set([...extra, ...autoKw])], addedAt: new Date().toISOString().split('T')[0] });
    writeAiDb(db);
    return res.json({ msg: 'Knowledge trained', count: db.knowledge.length, entry: db.knowledge[db.knowledge.length - 1] });
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

app.put('/api/ai/behaviorals', (req, res) => {
  if (!requireSuperAdminOnly(req, res)) return;
  try {
    const attitude = String((req.body && req.body.behaviorals) || '').trim();
    if (!attitude) return res.status(400).json({ msg: 'Attitude / behavioral text required' });
    const db = readAiDb();
    db.behaviorals = attitude;
    writeAiDb(db);
    return res.json({ msg: 'Behavioral attitude saved', behaviorals: db.behaviorals });
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

app.delete('/api/ai/knowledge/:id', (req, res) => {
  if (!requireSuperAdminOnly(req, res)) return;
  const db = readAiDb();
  const id = Number(req.params.id);
  db.knowledge = (db.knowledge || []).filter(k => k.id !== id);
  writeAiDb(db);
  return res.json({ msg: 'Deleted', count: db.knowledge.length });
});

// ===================== AI UPGRADE: persona prompt, learning, fact-based answers =====================
/* AI_HELPERS_START */
// ---- Behaviour prompt -> concrete rules (so changing the prompt really changes how the AI talks)
function parseAiDirectives(text) {
  const t = String(text || '');
  const d = { name: '', greeting: '', signOff: '', emoji: '', addressByName: false, followUp: '', avoid: [] };
  const STOP = new Set(['a', 'an', 'the', 'friendly', 'helpful', 'professional', 'very', 'my', 'our', 'here', 'there', 'not', 'never', 'always', 'only', 'also', 'warm', 'polite', 'calm', 'simple', 'short', 'brief', 'concise', 'formal', 'casual', 'kind', 'smart', 'expert', 'to', 'and']);
  let m = t.match(/\b(?:your name is|call yourself|you are called|introduce yourself as|you are named|you're named)\s+["'“]?([A-Z][A-Za-z'’-]{1,19})/);
  if (!m) m = t.match(/\b[Yy]ou are\s+([A-Z][A-Za-z'’-]{1,19})\b/);
  if (m && !STOP.has(m[1].toLowerCase())) d.name = m[1];
  m = t.match(/\bgreet(?:ing)?s?\b[^"“'\n]{0,60}["“']([^"”'\n]{3,160})["”']/i); if (m) d.greeting = m[1].trim();
  m = t.match(/\b(?:end|close|finish|sign off|conclude)\b[^"“'\n]{0,50}["“']([^"”'\n]{2,120})["”']/i); if (m) d.signOff = m[1].trim();
  if (/\bno emoji/i.test(t)) d.emoji = 'none';
  else if (/\b(?:use|add|include)\s+(?:a few |some |friendly )?emojis?\b|\bemojis? (?:are )?(?:welcome|encouraged)\b/i.test(t)) d.emoji = 'light';
  if (/\b(?:address|call|greet)\s+(?:the\s+)?(?:user|customer|visitor|person)s?\s+by\s+(?:their\s+)?name\b|\buse (?:the )?(?:user|customer|visitor)'?s? name\b/i.test(t)) d.addressByName = true;
  if (/\bask (?:a |one )?follow[- ]?up question|\bend (?:with|by asking) a question|\bask if (?:they|the (?:user|customer)) need(?:s)? (?:anything|more)/i.test(t)) d.followUp = 'Is there anything else I can help you with?';
  const re = /\b(?:never|don't|do not|avoid)\s+(?:say|use|write)\s+["“']([^"”']{2,60})["”']/gi; while ((m = re.exec(t))) d.avoid.push(m[1]);
  return d;
}
function describeAiDirectives(d) {
  const o = [];
  if (d.name) o.push('Calls itself "' + d.name + '"');
  if (d.greeting) o.push('Greets with: "' + d.greeting + '"');
  if (d.signOff) o.push('Ends replies with: "' + d.signOff + '"');
  if (d.emoji === 'light') o.push('Uses a friendly emoji now and then'); if (d.emoji === 'none') o.push('No emojis');
  if (d.addressByName) o.push("Uses the customer's name");
  if (d.followUp) o.push('Asks if anything else is needed');
  d.avoid.forEach(a => o.push('Never says "' + a + '"'));
  return o;
}
function aiSplitSentences(s) { return String(s || '').replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+/).filter(Boolean); }
function applyPersonaLayer(reply, db, conv, opts) {
  let r = String(reply || '').trim(); if (!r) return r;
  const d = parseAiDirectives((db && db.behaviorals) || ''); opts = opts || {};
  const assistantCount = ((conv && conv.messages) || []).filter(m => m.role === 'assistant').length;
  d.avoid.forEach(a => { r = r.replace(new RegExp(a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '').replace(/\s{2,}/g, ' ').replace(/\s+([.,!?])/g, '$1').trim(); });
  const first = String((conv && conv.name) || opts.name || '').trim().split(/\s+/)[0];
  if (d.addressByName && first && !opts.skipName && (assistantCount === 0 || assistantCount % 4 === 0)) {
    r = first + ', ' + (/^[A-Z][a-z]/.test(r) && !/^(I|I'm|I’m|NOA)\b/.test(r) ? r.charAt(0).toLowerCase() + r.slice(1) : r);
  }
  if (d.followUp && !opts.skipFollowUp && !/\?\s*$/.test(r) && assistantCount % 2 === 1) r += ' ' + d.followUp;
  if (d.emoji === 'light' && assistantCount % 2 === 0 && /[.!]$/.test(r)) r += ' 😊';
  if (d.signOff && !r.toLowerCase().includes(d.signOff.toLowerCase())) r += ' ' + d.signOff;
  return r;
}
// ---- Learning helpers
function aiStem(t) { let w = String(t).toLowerCase(); if (w.length > 5) w = w.replace(/(ing|ed)$/, ''); if (/ies$/.test(w) && w.length > 4) return w.replace(/ies$/, 'y'); return w.replace(/([^s])s$/, '$1'); }
function aiTokenSimilarity(aTokens, bTokens) {
  const a = new Set((aTokens || []).map(aiStem)), b = new Set((bTokens || []).map(aiStem));
  if (!a.size || !b.size) return 0;
  let inter = 0; a.forEach(x => { if (b.has(x)) inter++; });
  return inter / Math.min(a.size, b.size) * (inter / Math.max(a.size, b.size) * 0.5 + 0.5);
}
function aiNormQ(q) { return String(q || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim(); }
function logAiLearning(db, question, answer, reason, convId) {
  const q = String(question || '').trim().slice(0, 300); if (q.length < 3) return;
  db.learning = Array.isArray(db.learning) ? db.learning : [];
  const key = aiNormQ(q);
  const ex = db.learning.find(x => aiNormQ(x.question) === key);
  const now = new Date().toISOString();
  if (ex) { ex.count = (ex.count || 1) + 1; ex.lastAt = now; if (reason === 'thumbs-down') ex.reason = reason; if (answer) ex.answer = String(answer).slice(0, 400); }
  else db.learning.push({ id: Date.now() + Math.floor(Math.random() * 1000), question: q, answer: String(answer || '').slice(0, 400), reason, count: 1, convId: convId || '', firstAt: now, lastAt: now });
  if (db.learning.length > 300) db.learning = db.learning.slice(-300);
}
// Turn pasted text into knowledge entries: "Q: ... A: ..." pairs, or paragraphs (long ones are split so they match better)
function parseBulkKnowledge(text) {
  const raw = String(text || '').replace(/\r/g, '').trim(); if (!raw) return [];
  const out = [];
  const blocks = raw.split(/\n\s*\n+/);
  for (const blk of blocks) {
    const b = blk.trim(); if (b.length < 8) continue;
    const qa = b.match(/^(?:q(?:uestion)?\s*[:.\-]\s*)([\s\S]+?)\n\s*(?:a(?:nswer)?\s*[:.\-]\s*)([\s\S]+)$/i);
    if (qa) { out.push({ title: qa[1].trim().slice(0, 140), questions: [qa[1].trim()], text: qa[2].trim() }); continue; }
    if (b.length <= 650) { out.push({ title: '', questions: [], text: b }); continue; }
    const ss = aiSplitSentences(b); let cur = '';
    for (const s of ss) { if ((cur + ' ' + s).length > 420 && cur) { out.push({ title: '', questions: [], text: cur.trim() }); cur = s; } else cur += ' ' + s; }
    if (cur.trim().length >= 8) out.push({ title: '', questions: [], text: cur.trim() });
  }
  return out;
}
// Keep "9 a.m.", "Mr.", "3.5", e-mail addresses and links in one piece while we split text into sentences
function aiProtect(t) {
  return String(t)
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, m => m.replace(/\./g, '\u0001'))
    .replace(/https?:\/\/[^\s]*[^\s.,;:!?)]|www\.[^\s]*[^\s.,;:!?)]/gi, m => m.replace(/\./g, '\u0001'))
    .replace(/\b(?:[ap]\.m|e\.g|i\.e)\./gi, m => m.replace(/\./g, '\u0001'))
    .replace(/\b(?:Mr|Mrs|Ms|Dr|Prof|St|No|Jr|Sr|vs|etc)\./g, m => m.replace(/\./g, '\u0001'))
    .replace(/\d\.\d/g, m => m.replace('.', '\u0001'));
}
function aiUnprotect(t) { return String(t).replace(/\u0001/g, '.'); }
function aiSplitFacts(text) {
  const t = aiProtect(String(text || '').replace(/\r/g, '').replace(/\n+/g, '. '));
  return t.split(/(?<=[.!?])\s+(?=["'(\[]?[A-Z0-9])/).map(x => aiUnprotect(x).trim()).filter(Boolean);
}
// Does the question really share a content word with this knowledge entry? (stops invented answers to unrelated questions)
function aiHasGrounding(question, item) {
  const GENERIC = new Set(['what', 'how', 'when', 'where', 'who', 'why', 'which', 'is', 'are', 'was', 'were', 'the', 'can', 'could', 'would', 'should', 'you', 'your', 'do', 'does', 'did', 'have', 'has', 'i', 'me', 'my', 'we', 'our', 'a', 'an', 'of', 'to', 'for', 'in', 'on', 'at', 'and', 'or', 'it', 'its', 'this', 'that', 'there', 'please', 'tell', 'about', 'much', 'many', 'any', 'know', 'want', 'need', 'give', 'show', 'get', 'with', 'from', 'be', 'if', 'so']);
  const q = tokenize(question).map(aiStem).filter(t => t.length > 2 && !GENERIC.has(t));
  if (!q.length) return true;
  const hay = new Set(tokenize([item.text, item.title, (item.keywords || []).join(' '), (item.questions || []).join(' '), item.category].join(' ')).map(aiStem));
  return q.some(t => hay.has(t));
}
// Clean, correctly punctuated English: spacing, capital letters, "I", terminal punctuation, joined fragments
function polishAiEnglish(text) {
  let t = String(text || '').replace(/\r/g, '').trim();
  if (!t) return t;
  t = aiProtect(t.replace(/^\s*(?:[-•*]|\d+[.)])\s+/gm, ''));
  t = t.replace(/\s*\n+\s*/g, '. ').replace(/[ \t]+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/([,;:])(?=[^\s\d"')\]])/g, '$1 ')
    .replace(/([.!?])(?=[A-Z][a-z])/g, '$1 ')
    .replace(/\b([A-Za-z]{3,})\s+\1\b/gi, '$1')
    .replace(/\bi\b(?=['’]|\s|$|[,.!?])/g, 'I').replace(/\bi(['’])(m|ll|ve|d)\b/gi, (m, q, e) => 'I' + q + e.toLowerCase())
    .replace(/\.{2,}/g, '.').replace(/([!?])\1+/g, '$1').replace(/\.\s*\./g, '.').replace(/([,;:])\s*([.!?])/g, '$2');
  const parts = t.split(/(?<=[.!?]["')\]]?)\s+(?=["'(\[]?[A-Za-z0-9\u0001])/).map(x => x.trim()).filter(Boolean);
  const out = []; const seen = new Set();
  parts.forEach(p => {
    let x = p.replace(/^[,;:\s]+/, '');
    x = x.replace(/^([^A-Za-z0-9]*)([a-z])/, (m, pre, c) => pre + c.toUpperCase());
    if (!/[.!?]["')\]]*$/.test(x)) x += '.';
    const k = x.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (k.length > 3 && seen.has(k)) return;
    seen.add(k); out.push(x);
  });
  return aiUnprotect(out.join(' '));
}
// Short plain-language topic names the assistant can help with (from the knowledge base)
function aiTopicList(db, n) {
  const names = [], seen = new Set();
  const push = (v) => { const x = String(v || '').trim(); const k = x.toLowerCase(); if (x && x.length < 40 && !seen.has(k)) { seen.add(k); names.push(x); } };
  const ks = (db && db.knowledge) || [];
  ks.slice().sort((a, b) => (b.hits || 0) - (a.hits || 0)).forEach(k => { if (names.length < (n || 4)) push(k.category || k.title); });
  ks.forEach(k => { if (names.length < (n || 4) && (k.keywords || [])[0] && String(k.keywords[0]).length > 3) push(k.keywords[0]); });
  return names.slice(0, n || 4);
}
function aiTopicsPhrase(db) {
  const t = aiTopicList(db, 4); if (!t.length) return 'our programmes, registration and more';
  const l = t.map(x => x.toLowerCase()); return l.length === 1 ? l[0] : l.slice(0, -1).join(', ') + ' and ' + l[l.length - 1];
}
/* AI_HELPERS_END */

function aiKnowledgeTitle(k) {
  if (k.title) return k.title;
  const kw = (k.keywords || []).filter(x => String(x).length > 3).slice(0, 2);
  return kw.length ? 'Tell me about ' + kw.join(' and ') : String(k.text || '').split(/(?<=[.!?])\s+/)[0].slice(0, 60);
}
function aiSuggestions(question, db, matchedIds, ctx) {
  const used = new Set(matchedIds || []);
  const ranked = rankKnowledge(question, db.knowledge || [], ctx).filter(r => !used.has(r.item.id)).slice(0, 3).map(r => r.item);
  let pool = ranked;
  if (pool.length < 3) {
    const pop = (db.knowledge || []).filter(k => !used.has(k.id) && !pool.includes(k)).sort((a, b) => (b.hits || 0) - (a.hits || 0)).slice(0, 3 - pool.length);
    pool = pool.concat(pop);
  }
  return pool.map(k => (k.questions && k.questions[0]) || aiKnowledgeTitle(k)).filter(Boolean).slice(0, 3);
}

// ---- behaviour preview + live test
app.post('/api/ai/behavior-preview', (req, res) => {
  if (!requireSuperAdminOnly(req, res)) return;
  const d = parseAiDirectives((req.body && req.body.behaviorals) || '');
  return res.json({ understood: describeAiDirectives(d), directives: d });
});
app.post('/api/ai/test', (req, res) => {
  if (!requireSuperAdminOnly(req, res)) return;
  try {
    const q = String((req.body && req.body.question) || '').trim(); if (!q) return res.status(400).json({ msg: 'Type a question to test' });
    const db = JSON.parse(JSON.stringify(readAiDb()));
    if (req.body && typeof req.body.behaviorals === 'string' && req.body.behaviorals.trim()) db.behaviorals = req.body.behaviorals;
    const conv = { messages: [], name: 'Ada' };
    const out = buildAiReply(q, db, conv);
    const reply = applyPersonaLayer(out.reply, db, conv, { name: 'Ada' });
    const sources = (out.matched || []).map(m => { const k = (db.knowledge || []).find(x => x.id === m.id); return k ? { id: k.id, score: m.score, title: aiKnowledgeTitle(k), snippet: String(k.text).slice(0, 140) } : null; }).filter(Boolean);
    return res.json({ reply, confidence: out.confidence, sources, understood: describeAiDirectives(parseAiDirectives(db.behaviorals || '')) });
  } catch (e) { return res.status(500).json({ msg: e.message }); }
});

// ---- knowledge management
app.put('/api/ai/knowledge/:id', (req, res) => {
  if (!requireSuperAdminOnly(req, res)) return;
  const db = readAiDb(); const k = (db.knowledge || []).find(x => x.id === Number(req.params.id));
  if (!k) return res.status(404).json({ msg: 'Entry not found' });
  const b = req.body || {};
  if (b.text != null) { const t = String(b.text).trim(); if (t.length < 8) return res.status(400).json({ msg: 'Text must be at least 8 characters' }); k.text = t; }
  if (b.title != null) k.title = String(b.title).trim().slice(0, 140);
  if (b.category != null) k.category = String(b.category).trim().slice(0, 40);
  if (b.keywords != null) k.keywords = (Array.isArray(b.keywords) ? b.keywords : String(b.keywords).split(',')).map(s => String(s).trim()).filter(Boolean).slice(0, 40);
  if (b.questions != null) k.questions = (Array.isArray(b.questions) ? b.questions : String(b.questions).split('\n')).map(s => String(s).trim()).filter(Boolean).slice(0, 20);
  writeAiDb(db); return res.json({ msg: 'Updated', entry: k });
});
app.post('/api/ai/train/bulk', (req, res) => {
  if (!requireSuperAdminOnly(req, res)) return;
  try {
    const items = parseBulkKnowledge(req.body && req.body.text); const cat = String((req.body && req.body.category) || '').trim().slice(0, 40);
    if (!items.length) return res.status(400).json({ msg: 'Nothing to import. Paste paragraphs, or "Q: ... A: ..." pairs separated by a blank line.' });
    const db = readAiDb(); db.knowledge = db.knowledge || []; let added = 0, skipped = 0; const base = Date.now();
    items.slice(0, 300).forEach((it, i) => {
      const nt = aiNormQ(it.text);
      if (db.knowledge.some(k => { const e = aiNormQ(k.text); return e === nt || aiTokenSimilarity(tokenize(e), tokenize(nt)) > 0.92; })) { skipped++; return; }
      db.knowledge.push({ id: base + i, text: it.text, title: it.title, questions: it.questions, category: cat, keywords: [...new Set(tokenize(it.title + ' ' + it.text).slice(0, 12))], addedAt: new Date().toISOString().split('T')[0] });
      added++;
    });
    writeAiDb(db); return res.json({ msg: 'Imported ' + added + ' entr' + (added === 1 ? 'y' : 'ies') + (skipped ? ', skipped ' + skipped + ' duplicate(s)' : ''), added, skipped, count: db.knowledge.length });
  } catch (e) { return res.status(500).json({ msg: e.message }); }
});

// ---- learning inbox (questions the AI could not answer, or that got a thumbs-down)
app.get('/api/ai/learning', (req, res) => {
  if (!requireSuperAdminOnly(req, res)) return;
  const db = readAiDb(); const list = (db.learning || []).slice().sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)));
  return res.json({ items: list, knowledgeCount: (db.knowledge || []).length });
});
app.post('/api/ai/learning/:id/teach', (req, res) => {
  if (!requireSuperAdminOnly(req, res)) return;
  const db = readAiDb(); const it = (db.learning || []).find(x => x.id === Number(req.params.id));
  if (!it) return res.status(404).json({ msg: 'Not found' });
  const answer = String((req.body && req.body.answer) || '').trim(); if (answer.length < 8) return res.status(400).json({ msg: 'Write the answer (at least 8 characters)' });
  db.knowledge = db.knowledge || [];
  db.knowledge.push({ id: Date.now(), text: answer, title: it.question.slice(0, 140), questions: [it.question], category: String((req.body && req.body.category) || '').slice(0, 40),
    keywords: [...new Set(tokenize(it.question + ' ' + answer).slice(0, 12))], addedAt: new Date().toISOString().split('T')[0] });
  db.learning = db.learning.filter(x => x.id !== it.id); writeAiDb(db);
  return res.json({ msg: 'Learned. The AI will now answer this.', count: db.knowledge.length });
});
app.delete('/api/ai/learning/:id', (req, res) => {
  if (!requireSuperAdminOnly(req, res)) return;
  const db = readAiDb(); db.learning = (db.learning || []).filter(x => x.id !== Number(req.params.id)); writeAiDb(db); return res.json({ msg: 'Dismissed' });
});

// ---- customer feedback on an answer (👍 / 👎)
app.post('/api/ai/feedback', (req, res) => {
  try {
    const { conversationId, visitorId, messageIndex, value } = req.body || {};
    const store = readAiConv(); const conv = (store.conversations || []).find(c => c.id === conversationId);
    if (!conv || conv.visitorId !== visitorId) return res.status(403).json({ msg: 'Forbidden' });
    const m = (conv.messages || [])[Number(messageIndex)]; if (!m || m.role !== 'assistant') return res.status(404).json({ msg: 'Message not found' });
    const v = Number(value) > 0 ? 1 : -1; m.feedback = v; writeAiConv(store);
    const db = readAiDb();
    (m.matched || []).forEach(id => { const k = (db.knowledge || []).find(x => x.id === id); if (k) { if (v > 0) k.helpful = (k.helpful || 0) + 1; else k.unhelpful = (k.unhelpful || 0) + 1; } });
    if (v < 0) { const prev = (conv.messages || []).slice(0, Number(messageIndex)).reverse().find(x => x.role === 'user'); if (prev) logAiLearning(db, prev.text, m.text, 'thumbs-down', conv.id); }
    writeAiDb(db); return res.json({ ok: true });
  } catch (e) { return res.status(500).json({ msg: e.message }); }
});

// ===================== PUBLIC CHAT ENDPOINTS =====================

app.post('/api/ai/chat', (req, res) => {
  try {
    const { message, visitorId, name, email, phone, conversationId } = req.body || {};
    const text = String(message || '').trim();
    if (!text) return res.status(400).json({ msg: 'Message required' });

    const db = readAiDb();
    let { store, conv } = getActiveConversation(readAiConv(), { conversationId, visitorId });
    store.conversations = store.conversations || [];
    const expiredRestart = conversationId && !conv;

    if (!conv) {
      conv = {
        id: 'c' + Date.now() + Math.random().toString(36).slice(2, 7),
        visitorId: visitorId || ('v' + Date.now()),
        name: name || '',
        email: email || '',
        phone: phone || '',
        messages: [],
        summary: '',
        status: 'ai',
        unreadModerator: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      store.conversations.unshift(conv);
    }

    if (name) conv.name = String(name).trim();
    if (email) conv.email = String(email).trim();
    if (phone) conv.phone = String(phone).trim();

    conv.messages.push({ role: 'user', text, at: new Date().toISOString()});

    const entities = extractEntities(text);
    const wantsHuman = entities.wantsHuman;

    let replyObj;
    let ephemeral = false;
    if (conv.status === 'handoff' || conv.status === 'open') {
      // Tell the user once; further user messages stay quiet (ephemeral, not saved)
      const alreadyTold = (conv.messages || []).some(m =>
        m.role === 'assistant' && /moderator/i.test(String(m.text || ''))
      );
      replyObj = {
        reply: alreadyTold
          ? ''
          : 'A moderator will continue this chat soon. You can keep adding details.',
        confidence: 0,
        matched: []
      };
      ephemeral = true;
      conv.unreadModerator = true;
    } else {
      replyObj = buildAiReply(text, db, conv);
      // The behaviour prompt decides the name, greeting and style
      const dirs = parseAiDirectives(db.behaviorals || '');
      if (entities.isGreeting && dirs.greeting) replyObj.reply = dirs.greeting.replace(/\{name\}/gi, dirs.name || 'NOA');
      else if (dirs.name) replyObj.reply = String(replyObj.reply).replace(/\bI['\u2019]m NOA\b/g, "I'm " + dirs.name);
      replyObj.reply = applyPersonaLayer(replyObj.reply, db, conv, { skipFollowUp: !!wantsHuman });
      if (wantsHuman) {
        conv.status = 'handoff';
        conv.unreadModerator = true;
        conv.summary = summarizeConversation(conv.messages);
      }
    }

    // Ephemeral queue notices are shown once in the UI only — not saved in the thread
    if (!ephemeral) {
      conv.messages.push({ role: 'assistant', text: replyObj.reply, at: new Date().toISOString(), matched: (replyObj.matched || []).map(m => m.id) });
    }
    // Learn from the conversation: count which knowledge was used, and queue questions the AI could not answer
    let suggestions = [];
    if (!ephemeral) {
      let dirty = false;
      const matchedIds = (replyObj.matched || []).map(m => m.id);
      if (matchedIds.length) { (db.knowledge || []).forEach(k => { if (matchedIds.includes(k.id)) { k.hits = (k.hits || 0) + 1; k.lastUsed = new Date().toISOString(); dirty = true; } }); }
      const smalltalk = entities.isGreeting || entities.isThanks || entities.isGoodbye || entities.isHowAreYou || wantsHuman;
      if (!smalltalk && (!matchedIds.length || (replyObj.confidence || 0) < 2.5)) { logAiLearning(db, text, replyObj.reply, 'no-match', conv.id); dirty = true; }
      if (dirty) { try { writeAiDb(db); } catch (e) {} }
      try { suggestions = aiSuggestions(text, db, matchedIds, buildContext(conv)); } catch (e) { suggestions = []; }
    }
    conv.updatedAt = new Date().toISOString();
    conv.summary = summarizeConversation(conv.messages);
    writeAiConv(store);

    return res.json({
      reply: replyObj.reply,
      suggestions,
      messageIndex: ephemeral ? null : conv.messages.length - 1,
      confidence: replyObj.confidence,
      ephemeral: ephemeral,
      conversationId: conv.id,
      visitorId: conv.visitorId,
      status: conv.status,
      needsContact: !(conv.name && conv.email && conv.phone),
      restarted: !!expiredRestart,
      expiresInHours: 24
    });
  } catch (err) {
    console.error('AI chat error:', err);
    return res.status(500).json({ msg: err.message });
  }
});

app.post('/api/ai/handoff', (req, res) => {
  try {
    const { conversationId, name, email, phone } = req.body || {};
    const store = pruneExpiredConversations(readAiConv());
    const conv = (store.conversations || []).find(c => c.id === conversationId);
    if (!conv || isConversationExpired(conv)) {
      return res.status(410).json({ msg: 'Conversation expired after 24 hours of inactivity. Start a new chat.', expired: true });
    }
    if (name) conv.name = String(name).trim();
    if (email) conv.email = String(email).trim();
    if (phone) conv.phone = String(phone).trim();
    conv.status = 'handoff';
    conv.unreadModerator = true;
    conv.summary = summarizeConversation(conv.messages);
    conv.messages.push({ role: 'assistant', text: 'A moderator has been notified. They will continue this conversation with you shortly.', at: new Date().toISOString() });
    conv.updatedAt = new Date().toISOString();
    writeAiConv(store);
    return res.json({ msg: 'Moderator notified', conversation: { id: conv.id, status: conv.status } });
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

app.get('/api/ai/my-conversations', (req, res) => {
  try {
    const visitorId = req.query.visitorId;
    if (!visitorId) return res.status(400).json({ msg: 'visitorId required' });
    const store = pruneExpiredConversations(readAiConv());
    const list = (store.conversations || [])
      .filter(c => c.visitorId === visitorId && !isConversationExpired(c))
      .map(c => ({ id: c.id, status: c.status, name: c.name, updatedAt: c.updatedAt, preview: (c.messages || []).slice(-1)[0]?.text?.slice(0, 80) || '', expiresInHours: 24 }));
    return res.json(list);
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

app.get('/api/ai/conversation/:id', (req, res) => {
  try {
    const store = pruneExpiredConversations(readAiConv());
    const conv = (store.conversations || []).find(c => c.id === req.params.id);
    if (!conv || isConversationExpired(conv)) {
      return res.status(410).json({ msg: 'Conversation expired after 24 hours of inactivity. Start a new chat.', expired: true });
    }
    const visitorId = req.query.visitorId;
    const token = req.headers.authorization?.split(' ')[1];
    let isStaff = false;
    if (token) {
      try {
        const d = jwt.verify(token, JWT_SECRET);
        const role = String(d.role || '').toLowerCase();
        isStaff = role === 'super_admin' || role === 'admin' || role === 'moderator' || d.type === 'admin';
      } catch (e) {}
    }
    if (!isStaff && conv.visitorId !== visitorId) {
      return res.status(403).json({ msg: 'Forbidden' });
    }
    return res.json(conv);
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

app.get('/api/ai/inbox', (req, res) => {
  if (!requireAdminOrMod(req, res)) return;
  const store = pruneExpiredConversations(readAiConv());
  const list = (store.conversations || [])
    .filter(c => !isConversationExpired(c) && (c.status === 'handoff' || c.status === 'open' || c.unreadModerator))
    .map(c => ({ id: c.id, name: c.name || 'Visitor', email: c.email || '', phone: c.phone || '', status: c.status, unreadModerator: !!c.unreadModerator, summary: c.summary || '', updatedAt: c.updatedAt, messageCount: (c.messages || []).length }));
  return res.json(list);
});

app.get('/api/ai/unread-count', (req, res) => {
  if (!requireAdminOrMod(req, res)) return;
  const store = pruneExpiredConversations(readAiConv());
  const count = (store.conversations || []).filter(c => c.unreadModerator && !isConversationExpired(c)).length;
  return res.json({ count });
});

app.post('/api/ai/reply', (req, res) => {
  const decoded = requireAdminOrMod(req, res);
  if (!decoded) return;
  try {
    const { conversationId, message } = req.body || {};
    const text = String(message || '').trim();
    if (!conversationId || !text) return res.status(400).json({ msg: 'conversationId and message required' });
    const store = pruneExpiredConversations(readAiConv());
    const conv = (store.conversations || []).find(c => c.id === conversationId);
    if (!conv || isConversationExpired(conv)) {
      return res.status(410).json({ msg: 'Conversation expired after 24 hours of inactivity.', expired: true });
    }
    conv.messages.push({ role: 'moderator', text, at: new Date().toISOString(), by: decoded.username || decoded.name || 'Moderator' });
    conv.status = 'open';
    conv.unreadModerator = false;
    conv.updatedAt = new Date().toISOString();
    conv.summary = summarizeConversation(conv.messages);
    writeAiConv(store);
    return res.json({ msg: 'Reply sent', conversation: conv });
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

app.post('/api/ai/inbox/read', (req, res) => {
  if (!requireAdminOrMod(req, res)) return;
  const { conversationId } = req.body || {};
  const store = readAiConv();
  const conv = (store.conversations || []).find(c => c.id === conversationId);
  if (conv) {
    conv.unreadModerator = false;
    writeAiConv(store);
  }
  return res.json({ msg: 'ok' });
});


// ===================== SFU (C++ / mediasoup) JOIN TOKEN =====================
// OPTIONAL. The class works exactly as before without it (peer-to-peer video). When the SFU is configured and reachable the page
// uses it for smoother video in bigger classes, and falls back to peer-to-peer automatically if it is not.
// The secret is read from SFU_JOIN_SECRET, or automatically from SFU/.env when the SFU folder sits next to (or inside) this one.
(function autoLoadSfuSecret() {
  if (process.env.SFU_JOIN_SECRET) return;
  const candidates = [path.join(__dirname, 'SFU', '.env'), path.join(__dirname, '..', 'SFU', '.env')];
  for (const f of candidates) {
    try {
      if (!fs.existsSync(f)) continue;
      const m = fs.readFileSync(f, 'utf8').match(/^\s*SFU_JOIN_SECRET\s*=\s*(\S+)\s*$/m);
      const nm = fs.readFileSync(f, 'utf8').match(/^\s*NGINX_PORT\s*=\s*(\d+)/m);
      if (m && m[1] && !m[1].startsWith('CHANGE_ME')) {
        process.env.SFU_JOIN_SECRET = m[1];
        if (nm && !process.env.SFU_NGINX_PORT) process.env.SFU_NGINX_PORT = nm[1];
        console.log('[sfu] join secret loaded from ' + f);
        return;
      }
    } catch (e) { /* ignore */ }
  }
})();
app.get('/api/sfu/config', (req, res) => {
  res.json({
    enabled: Boolean(process.env.SFU_JOIN_SECRET) && String(process.env.SFU_ENABLED || '') === '1',   // opt-in: the class uses direct connections unless SFU_ENABLED=1
    port: parseInt(process.env.SFU_NGINX_PORT || '8080', 10),
    wsUrl: process.env.SFU_PUBLIC_WS_URL || '',          // e.g. wss://classes.example.com/sfu  (blank = same host as the page, SFU port)
    clientBundle: process.env.SFU_CLIENT_BUNDLE_URL || '' // e.g. https://classes.example.com/static/sfu-client.bundle.js
  });
});
app.post('/api/sfu/token', (req, res) => {
  const secret = process.env.SFU_JOIN_SECRET;
  if (!secret || secret.length < 16) return res.status(503).json({ msg: 'SFU is not configured (SFU_JOIN_SECRET)' });
  const auth = String(req.headers.authorization || '');
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  let decoded;
  try { decoded = jwt.verify(bearer, JWT_SECRET); } catch (e) { return res.status(401).json({ msg: 'Login required' }); }
  const code = String((req.body && req.body.code) || '').toUpperCase().trim();
  const room = code ? liveClasses.get(code) : null;
  if (!room) return res.status(404).json({ msg: 'That class is not live' });
  const uid = String(decoded.id != null ? decoded.id : decoded.username || '');
  if ((room.banned || []).some(b => String((b && (b.id != null ? b.id : b.userId)) != null ? (b.id != null ? b.id : b.userId) : b) === uid)) {
    return res.status(403).json({ msg: 'You were removed from this class' });
  }
  const isHost = String(room.hostId) === uid;
  const name = String((req.body && req.body.name) || decoded.name || decoded.username || 'Participant').slice(0, 80);
  const token = jwt.sign(
    { aud: 'noa-sfu', room: code, uid, name, host: isHost, sid: String((req.body && req.body.socketId) || '').slice(0, 64), produce: isHost || process.env.SFU_STUDENT_PUBLISH !== '0' },
    secret,
    { algorithm: 'HS256', expiresIn: '10m' }
  );
  res.json({ token, host: isHost, room: code });
});

// ===================== WEBRTC ICE CONFIG (STUN + TURN for cross-network) =====================
app.get('/api/webrtc-config', (req, res) => {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun4.l.google.com:19302' },
    // Public TURN relays (help when peers are on different networks / strict NAT)
    {
      urls: 'turn:openrelay.metered.ca:80',
      username: 'openrelayproject',
      credential: 'openrelayproject'
    },
    {
      urls: 'turn:openrelay.metered.ca:443',
      username: 'openrelayproject',
      credential: 'openrelayproject'
    },
    {
      urls: 'turn:openrelay.metered.ca:443?transport=tcp',
      username: 'openrelayproject',
      credential: 'openrelayproject'
    },
    {
      urls: 'turns:openrelay.metered.ca:443?transport=tcp',
      username: 'openrelayproject',
      credential: 'openrelayproject'
    }
  ];
  // Optional private TURN from .env (recommended for production)
  // TURN_URLS=turn:your.server:3478,turns:your.server:5349
  // TURN_USERNAME=...
  // TURN_CREDENTIAL=...
  const turnUrls = (process.env.TURN_URLS || '').split(',').map(u => u.trim()).filter(Boolean);
  const turnUser = process.env.TURN_USERNAME || '';
  const turnCred = process.env.TURN_CREDENTIAL || '';
  turnUrls.forEach(url => {
    iceServers.push({
      urls: url,
      username: turnUser,
      credential: turnCred
    });
  });
  return res.json({
    iceServers,
    iceCandidatePoolSize: 10,
    iceTransportPolicy: 'all'
  });
});

// ===================== CLASS SUMMARIES (Supabase json_documents) =====================
const CLASS_SUM_FILE = 'class-summaries.json';
function readClassSummaries() {
  try {
    const data = readJson(CLASS_SUM_FILE);
    if (!data.summaries) data.summaries = [];
    return data;
  } catch (e) {
    return { summaries: [] };
  }
}
function writeClassSummaries(data) {
  writeJson(CLASS_SUM_FILE, data || { summaries: [] });
}

app.get('/api/class-summaries', (req, res) => {
  try {
    const data = readClassSummaries();
    const list = (data.summaries || []).slice().sort((a, b) =>
      String(b.date || '').localeCompare(String(a.date || ''))
    );
    return res.json(list);
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

app.get('/api/class-summaries/:id', (req, res) => {
  const data = readClassSummaries();
  const item = (data.summaries || []).find(s => String(s.id) === String(req.params.id));
  if (!item) return res.status(404).json({ msg: 'Summary not found' });
  return res.json(item);
});

app.post('/api/class-summaries', (req, res) => {
  const decoded = requireHostAuth(req, res);
  if (!decoded) return;
  const { topic, date, details, fullSummary, classCode, hostName } = req.body || {};
  if (!(topic || '').trim()) return res.status(400).json({ msg: 'Topic is required' });
  const data = readClassSummaries();
  data.summaries = data.summaries || [];
  const item = {
    id: 'CS-' + Date.now().toString(36).toUpperCase(),
    topic: String(topic).trim(),
    date: (date || new Date().toISOString().slice(0, 10)).trim(),
    details: String(details || '').trim(),
    fullSummary: String(fullSummary || details || '').trim(),
    classCode: (classCode || '').toString().toUpperCase(),
    hostName: hostName || decoded.username || decoded.name || 'Host',
    authorId: decoded.id || null,
    authorUsername: decoded.username || '',
    authorRole: decoded.role || '',
    createdAt: new Date().toISOString()
  };
  data.summaries.unshift(item);
  writeClassSummaries(data);
  return res.status(201).json(item);
});

function canManageClassSummary(decoded, item) {
  if (!decoded || !item) return false;
  const role = String(decoded.role || '').toLowerCase();
  if (role === 'super_admin' || role === 'admin' || decoded.type === 'admin' && role !== 'moderator') {
    // super admin + admin always
    if (role === 'super_admin' || role === 'admin') return true;
  }
  if (role === 'super_admin' || role === 'admin') return true;
  // author (staff/moderator who wrote it)
  if (item.authorId != null && decoded.id != null && String(item.authorId) === String(decoded.id)) return true;
  if (item.authorUsername && decoded.username &&
      String(item.authorUsername).toLowerCase() === String(decoded.username).toLowerCase()) return true;
  // moderators: treat as admin-level for summaries
  if (role === 'moderator') return true;
  return false;
}

app.put('/api/class-summaries/:id', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const data = readClassSummaries();
    const idx = (data.summaries || []).findIndex(s => String(s.id) === String(req.params.id));
    if (idx < 0) return res.status(404).json({ msg: 'Summary not found' });
    const item = data.summaries[idx];
    if (!canManageClassSummary(decoded, item)) {
      return res.status(403).json({ msg: 'Only the author or an admin can edit this summary' });
    }
    const { topic, date, details, fullSummary } = req.body || {};
    if (topic != null) item.topic = String(topic).trim();
    if (date != null) item.date = String(date).trim();
    if (details != null) item.details = String(details).trim();
    if (fullSummary != null) item.fullSummary = String(fullSummary).trim();
    item.updatedAt = new Date().toISOString();
    data.summaries[idx] = item;
    writeClassSummaries(data);
    return res.json(item);
  } catch (err) {
    return res.status(401).json({ msg: err.message });
  }
});

app.delete('/api/class-summaries/:id', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const data = readClassSummaries();
    const idx = (data.summaries || []).findIndex(s => String(s.id) === String(req.params.id));
    if (idx < 0) return res.status(404).json({ msg: 'Summary not found' });
    const item = data.summaries[idx];
    if (!canManageClassSummary(decoded, item)) {
      return res.status(403).json({ msg: 'Only the author or an admin can delete this summary' });
    }
    data.summaries.splice(idx, 1);
    writeClassSummaries(data);
    return res.json({ msg: 'Summary deleted', id: req.params.id });
  } catch (err) {
    return res.status(401).json({ msg: err.message });
  }
});


// ===================== SOCKET.IO + WEBRTC SIGNALING =====================
// Room map: code -> Map(socketId -> { name, isHost })
const socketRooms = new Map();

// ---- Host "snooze": pause one participant's hand-raises and permission requests for a set time (undoable) ----
const classSnoozes = new Map();   // "ROOM|identity" -> until (ms epoch). Keyed by account, so rejoining does not escape it.
function snoozeKey(rc, sock) {
  const d = (sock && sock.data) || {};
  return String(rc) + '|' + (d.userId ? 'u:' + d.userId : d.email ? 'e:' + d.email : d.username ? 'n:' + d.username : 's:' + (sock && sock.id));
}
function snoozeUntilFor(rc, sock) {
  const k = snoozeKey(rc, sock);
  const u = classSnoozes.get(k) || 0;
  if (u && u <= Date.now()) { classSnoozes.delete(k); return 0; }
  return u;
}
setInterval(() => { const n = Date.now(); classSnoozes.forEach((u, k) => { if (u <= n) classSnoozes.delete(k); }); }, 10 * 60 * 1000).unref();

// Live Class Plus: per-room chat history, poll and room switches (memory only, cleared when the class ends)
const liveExtras = new Map();
function getLiveExtras(code) {
  let x = liveExtras.get(code);
  if (!x) {
    x = { chat: [], seq: 0, pinned: null, poll: null, chatLocked: false, reactionsOff: false, startedAt: Date.now() };
    liveExtras.set(code, x);
  }
  return x;
}
setInterval(() => {
  liveExtras.forEach((_, code) => { if (!socketRooms.has(code)) liveExtras.delete(code); });
}, 10 * 60 * 1000).unref();

io.on('connection', (socket) => {
  console.log('Socket connected:', socket.id);

  socket.on('join-room', ({ code, name, isHost, userId, email, username }) => {
    if (!code) return;
    const roomCode = String(code).toUpperCase();
    // Only the account that started the class may act as host
    let hostFlag = !!isHost;
    if (hostFlag && liveClasses.has(roomCode)) {
      const lcHost = liveClasses.get(roomCode);
      if (lcHost.hostId && String(userId) !== String(lcHost.hostId)) hostFlag = false;
    }
    socket.data.roomCode = roomCode;
    socket.data.name = name || 'Participant';
    socket.data.isHost = hostFlag;
    socket.data.userId = userId != null ? String(userId) : '';
    socket.data.email = (email || '').toLowerCase();
    socket.data.username = username || '';

    // Ban check for this class code
    if (typeof liveClasses !== 'undefined' && liveClasses.has(roomCode)) {
      const lc = liveClasses.get(roomCode);
      const banned = lc.banned || [];
      const blocked =
        banned.includes(String(socket.data.name).toLowerCase()) ||
        (socket.data.email && banned.includes(socket.data.email)) ||
        (socket.data.userId && banned.includes('id:' + socket.data.userId));
      if (blocked) {
        socket.emit('kicked', { reason: 'You were removed from this class and cannot rejoin this code.' });
        return;
      }
    }

    if (!socketRooms.has(roomCode)) socketRooms.set(roomCode, new Map());
    const room = socketRooms.get(roomCode);

    // Soft capacity (signaling only — WebRTC is star-topology on the client)
    const maxPart = Math.max(2, Math.min(2000, parseInt(process.env.CLASS_MAX_PARTICIPANTS || '500', 10) || 500));
    if (room.size >= maxPart) {
      socket.emit('kicked', {
        reason: 'This class is full (' + maxPart + ' participants). Try again later or ask the host to start a second session.'
      });
      return;
    }

    socket.join(roomCode);

    const peers = [];
    room.forEach((info, id) => {
      peers.push({
        id,
        name: info.name,
        isHost: info.isHost,
        email: info.email,
        username: info.username,
        userId: info.userId,
        mic: info.mic !== false,
        cam: info.cam !== false
      });
    });

    // Host may start with mic/cam on; participants start muted / cam-off until host permits
    const startMic = !!socket.data.isHost;
    const startCam = !!socket.data.isHost;
    room.set(socket.id, {
      name: socket.data.name,
      isHost: socket.data.isHost,
      email: socket.data.email,
      username: socket.data.username,
      userId: socket.data.userId,
      mic: startMic,
      cam: startCam
    });

    const members = [];
    room.forEach((info, id) => {
      members.push({
        id,
        name: info.name,
        isHost: info.isHost,
        email: info.email,
        username: info.username,
        userId: info.userId,
        mic: info.mic === true,
        cam: info.cam === true
      });
    });
    const count = room.size;

    // New joiner receives existing peers (client only opens WebRTC to host)
    socket.emit('room-peers', { peers, code: roomCode, count, members });
    // Still snoozed from before a reconnect? Tell them (and the host) again.
    if (!socket.data.isHost) {
      const sn = snoozeUntilFor(roomCode, socket);
      if (sn) {
        socket.emit('snoozed', { until: sn });
        socketRooms.get(roomCode) && socketRooms.get(roomCode).forEach(function (member, id) {
          if (member && member.isHost) io.to(id).emit('snooze-state', { to: socket.id, until: sn, name: socket.data.name || '' });
        });
      }
    }
    socket.to(roomCode).emit('user-joined', {
      id: socket.id,
      name: socket.data.name,
      isHost: socket.data.isHost,
      email: socket.data.email,
      username: socket.data.username,
      userId: socket.data.userId,
      mic: startMic,
      cam: startCam,
      count
    });
    // Host gets the full roster; everybody else only the count (keeps 100+ person rooms light)
    emitRoster(roomCode);

    // Late joiner: hand over the file the host is currently sharing
    if (typeof liveClasses !== 'undefined' && liveClasses.has(roomCode)) {
      const lcf = liveClasses.get(roomCode);
      if (lcf.sharedFile && lcf.sharedFile.url) socket.emit('file-share', { from: 'server', file: lcf.sharedFile });
    }

    if (typeof liveClasses !== 'undefined' && liveClasses.has(roomCode)) {
      const lc = liveClasses.get(roomCode);
      if (!lc.participants.includes(socket.data.name)) {
        lc.participants.push(socket.data.name);
      }
      try { saveLiveClassToDb(roomCode, lc); } catch (e) {}
    }

    console.log(`${socket.data.name} joined room ${roomCode} (${room.size} in room)`);
  });

  socket.on('kick-participant', ({ code, targetId, name }) => {
    if (!code || !targetId) return;
    const roomCode = String(code).toUpperCase();
    if (!socket.data.isHost || socket.data.roomCode !== roomCode) return;

    const room = socketRooms.get(roomCode);
    const targetInfo = room ? room.get(targetId) : null;
    const targetName = (targetInfo && targetInfo.name) || name || 'Participant';

    if (typeof liveClasses !== 'undefined' && liveClasses.has(roomCode)) {
      const lc = liveClasses.get(roomCode);
      lc.banned = lc.banned || [];
      const keys = [
        String(targetName).toLowerCase(),
        targetInfo && targetInfo.email,
        targetInfo && targetInfo.userId ? ('id:' + targetInfo.userId) : null
      ].filter(Boolean);
      keys.forEach(k => {
        if (!lc.banned.includes(k)) lc.banned.push(k);
      });
      lc.participants = (lc.participants || []).filter(p => p !== targetName);
      try { saveLiveClassToDb(roomCode, lc); } catch (e) {}
    }

    io.to(targetId).emit('kicked', {
      reason: 'You were removed from this class by the host. You cannot rejoin this class code.'
    });
    socket.to(roomCode).emit('participant-kicked', { id: targetId, name: targetName });

    if (room) room.delete(targetId);
    const targetSock = io.sockets.sockets.get(targetId);
    if (targetSock) {
      targetSock.leave(roomCode);
      targetSock.data.roomCode = null;
    }
  });

  // WebRTC signaling relay (offer / answer / ice-candidate)
  socket.on('signal', ({ to, data }) => {
    if (!to || !data) return;
    io.to(to).emit('signal', { from: socket.id, data });
  });

  // Whiteboard stroke sync
  socket.on('wb-draw', ({ code, stroke }) => {
    if (!code) return;
    socket.to(String(code).toUpperCase()).emit('wb-draw', { from: socket.id, stroke });
  });

  socket.on('wb-clear', ({ code }) => {
    if (!code) return;
    socket.to(String(code).toUpperCase()).emit('wb-clear', { from: socket.id });
  });
  socket.on('wb-undo', ({ code, sid, count }) => {
    if (!code) return;
    socket.to(String(code).toUpperCase()).emit('wb-undo', { from: socket.id, sid: sid, count: count });
  });
  socket.on('wb-redo', ({ code, stroke, strokes }) => {
    if (!code) return;
    socket.to(String(code).toUpperCase()).emit('wb-redo', { from: socket.id, stroke, strokes });
  });

  socket.on('file-annotate', ({ code, stroke }) => {
    if (!code || !stroke) return;
    socket.to(String(code).toUpperCase()).emit('file-annotate', { from: socket.id, stroke });
  });
  socket.on('file-annotate-clear', ({ code }) => {
    if (!code) return;
    socket.to(String(code).toUpperCase()).emit('file-annotate-clear', { from: socket.id });
  });
  socket.on('file-annotate-undo', ({ code, sid, count }) => {
    if (!code) return;
    socket.to(String(code).toUpperCase()).emit('file-annotate-undo', { from: socket.id, sid, count });
  });
  socket.on('file-annotate-redo', ({ code, stroke, strokes }) => {
    if (!code) return;
    socket.to(String(code).toUpperCase()).emit('file-annotate-redo', { from: socket.id, stroke, strokes });
  });
  // Host projects file view (zoom / page) to all participants
  socket.on('file-view-state', ({ code, zoom, page, fitLocked }) => {
    if (!code || !socket.data.isHost) return;
    socket.to(String(code).toUpperCase()).emit('file-view-state', {
      from: socket.id,
      zoom,
      page,
      fitLocked: !!fitLocked
    });
  });
  // Raise hand for questions
  socket.on('hand-raise', ({ code, raised, name }) => {
    if (!code) return;
    const rc = String(code).toUpperCase();
    if (raised && !socket.data.isHost) {
      const until = snoozeUntilFor(rc, socket);
      if (until) { socket.emit('snoozed', { until, blocked: 'hand' }); return; }   // host paused this person's requests
    }
    socket.to(rc).emit('hand-raise', {
      from: socket.id,
      name: name || socket.data.name || 'Participant',
      raised: !!raised
    });
  });
  // Host: snooze a participant's requests for N minutes (1-240), or undo it early
  function notifyHostsSnooze(rc, to, until, name) {
    const room = socketRooms.get(rc);
    if (!room) return;
    room.forEach(function (member, id) { if (member && member.isHost) io.to(id).emit('snooze-state', { to, until, name: name || '' }); });
  }
  socket.on('snooze-set', ({ code, to, minutes }) => {
    if (!code || !to || !socket.data.isHost) return;
    const rc = String(code).toUpperCase();
    if (socket.data.roomCode !== rc) return;
    const target = io.sockets.sockets.get(String(to));
    if (!target || target.data.roomCode !== rc || target.data.isHost) return;
    const mins = Math.max(1, Math.min(240, Math.round(Number(minutes) || 10)));
    const until = Date.now() + mins * 60000;
    classSnoozes.set(snoozeKey(rc, target), until);
    target.emit('snoozed', { until, minutes: mins, by: socket.data.name || 'Host' });
    io.to(rc).emit('hand-raise', { from: target.id, name: target.data.name || 'Participant', raised: false });   // lower any raised hand
    notifyHostsSnooze(rc, target.id, until, target.data.name);
  });
  socket.on('snooze-clear', ({ code, to }) => {
    if (!code || !to || !socket.data.isHost) return;
    const rc = String(code).toUpperCase();
    if (socket.data.roomCode !== rc) return;
    const target = io.sockets.sockets.get(String(to));
    if (!target || target.data.roomCode !== rc) return;
    classSnoozes.delete(snoozeKey(rc, target));
    target.emit('snoozed', { until: 0 });
    notifyHostsSnooze(rc, target.id, 0, target.data.name);
  });
  // A host (re)joining asks for the current snoozes so the badges are right
  socket.on('snooze-sync', ({ code }) => {
    if (!code || !socket.data.isHost) return;
    const rc = String(code).toUpperCase();
    const room = socketRooms.get(rc);
    if (!room || socket.data.roomCode !== rc) return;
    room.forEach(function (member, id) {
      const t = io.sockets.sockets.get(id);
      if (!t || t.data.isHost) return;
      const u = snoozeUntilFor(rc, t);
      if (u) socket.emit('snooze-state', { to: id, until: u, name: t.data.name || '' });
    });
  });
  socket.on('hand-allow', ({ code, to, name }) => {
    if (!code || !to || !socket.data.isHost) return;
    const rc = String(code).toUpperCase();
    // Notify the whole room so roster clears the hand; target gets the allow prompt
    io.to(rc).emit('hand-allow', {
      from: socket.id,
      to,
      name: name || 'Participant'
    });
  });

  // Participant requests mic/cam/board/file — only host can approve
  socket.on('media-request', ({ code, kind, name }) => {
    if (!code || !kind) return;
    const rc = String(code).toUpperCase();
    const room = socketRooms.get(rc);
    if (!room) return;
    if (!socket.data.isHost) {
      const until = snoozeUntilFor(rc, socket);
      if (until) { socket.emit('snoozed', { until, blocked: kind }); return; }
    }
    room.forEach(function (member, id) {
      if (member && member.isHost) {
        io.to(id).emit('media-request', {
          from: socket.id,
          kind: kind,
          name: name || socket.data.name || 'Participant'
        });
      }
    });
  });
  socket.on('media-approve', ({ code, to, kind, allow }) => {
    if (!code || !to || !socket.data.isHost) return;
    if (kind !== 'mic' && kind !== 'cam') return;
    const rc = String(code).toUpperCase();
    if (socket.data.roomCode !== rc) return;
    io.to(to).emit('media-approve', {
      from: socket.id,
      kind: kind,
      allow: !!allow
    });
    io.to(to).emit('host-control', {
      action: kind,
      value: !!allow,
      from: socket.id
    });
  });
  // Host grants/revokes board/file permissions for a participant
  socket.on('perm-set', ({ code, to, kind, allow, action }) => {
    if (!code || !to || !socket.data.isHost) return;
    const rc = String(code).toUpperCase();
    if (socket.data.roomCode !== rc) return;
    io.to(to).emit('perm-set', {
      from: socket.id,
      kind: kind,
      allow: !!allow,
      action: action || kind
    });
  });

  // Whiteboard state sync (late joiners) + media-state relay — LIVE CLASS v2
  socket.on('wb-request-state', ({ code, to }) => {
    if (!code || !to) return;
    io.to(to).emit('wb-request-state', { from: socket.id, code: String(code).toUpperCase() });
  });
  socket.on('wb-history', ({ code, to, strokes, open }) => {
    if (!code || !to) return;
    io.to(to).emit('wb-history', { from: socket.id, strokes: Array.isArray(strokes) ? strokes : [], open: !!open });
  });
  socket.on('media-state', ({ code, mic, cam }) => {
    if (!code) return;
    const rc = String(code).toUpperCase();
    const roomM = socketRooms.get(rc);
    const me = roomM && roomM.get(socket.id);
    if (me) { me.mic = !!mic; me.cam = !!cam; }
    socket.to(rc).emit('media-state', { from: socket.id, mic: !!mic, cam: !!cam });
  });

  // Host switches a participant's camera / mic off (or asks to turn it on)
  socket.on('host-control', ({ code, targetId, action, value }) => {
    if (!code || !targetId) return;
    const rc = String(code).toUpperCase();
    if (!socket.data.isHost || socket.data.roomCode !== rc) return;
    if (action !== 'cam' && action !== 'mic') return;
    const roomC = socketRooms.get(rc);
    if (!roomC || !roomC.has(targetId)) return;
    io.to(targetId).emit('host-control', { action, value: !!value, from: socket.id });
  });

  socket.on('file-close', ({ code }) => {
    if (!code) return;
    const rc = String(code).toUpperCase();
    if (!socket.data.isHost || socket.data.roomCode !== rc) return;
    if (liveClasses.has(rc)) {
      const lcc = liveClasses.get(rc);
      lcc.sharedFile = null;
      try { saveLiveClassToDb(rc, lcc); } catch (e) {}
    }
    socket.to(rc).emit('file-close', { from: socket.id });
  });

  // File share announce (host always; students only after host granted fileShare on client)
  socket.on('file-share', ({ code, file }) => {
    if (!code || !file) return;
    socket.to(String(code).toUpperCase()).emit('file-share', { from: socket.id, file });
  });

  socket.on('board-permission', ({ code, allowed }) => {
    if (!code) return;
    socket.to(String(code).toUpperCase()).emit('board-permission', {
      from: socket.id,
      allowed: !!allowed
    });
  });

  socket.on('class-chat', ({ code, text, name }) => {
    if (!code || !(text || '').trim()) return;
    const roomCode = String(code).toUpperCase();
    const body = String(text).trim().slice(0, 1000);
    const payload = {
      text: body,
      name: name || socket.data.name || 'Participant',
      at: new Date().toISOString(),
      from: socket.id
    };
    // Live notify only — persistence goes through /api/messages (host channel)
    io.to(roomCode).emit('class-chat', payload);
  });

  socket.on('class-event', ({ code, event, detail }) => {
    if (!code) return;
    const roomCode = String(code).toUpperCase();
    io.to(roomCode).emit('class-event', {
      event: event || 'note',
      detail: detail || '',
      name: socket.data.name || 'System',
      at: new Date().toISOString()
    });
  });

  socket.on('board-visibility', ({ code, open, full }) => {
    if (!code) return;
    socket.to(String(code).toUpperCase()).emit('board-visibility', {
      open: !!open,
      full: full !== undefined ? !!full : true,
      from: socket.id
    });
  });

  socket.on('board-size', ({ code, height, scrollBottom }) => {
    if (!code) return;
    const roomCode = String(code).toUpperCase();
    // Prefer live class host id; fall back to socket host flag
    let allowed = !!socket.data.isHost;
    try {
      const room = liveClasses.get(roomCode);
      if (room && room.hostId != null && socket.data.userId != null) {
        allowed = String(room.hostId) === String(socket.data.userId) || !!socket.data.isHost;
      }
    } catch (e) {}
    if (!allowed) return;
    const h = Number(height);
    if (!Number.isFinite(h)) return;
    socket.to(roomCode).emit('board-size', {
      from: socket.id,
      height: Math.max(300, Math.min(8000, h)),
      scrollBottom: scrollBottom !== false
    });
  });
  socket.on('board-scroll', ({ code, top, bottom }) => {
    if (!code) return;
    const roomCode = String(code).toUpperCase();
    if (!socket.data.isHost) {
      try {
        const room = liveClasses.get(roomCode);
        if (!(room && room.hostId != null && String(room.hostId) === String(socket.data.userId))) return;
      } catch (e) { return; }
    }
    socket.to(roomCode).emit('board-scroll', {
      from: socket.id,
      top: typeof top === 'number' ? top : undefined,
      bottom: !!bottom
    });
  });
  // Host's board position / size / scroll -> everyone else (so all screens show the same board area)
  socket.on('board-layout', (d) => {
    if (!d || !d.code || !socket.data.isHost) return;
    const f = (v, lo, hi) => (typeof v === 'number' && isFinite(v)) ? Math.max(lo, Math.min(hi, v)) : undefined;
    socket.to(String(d.code).toUpperCase()).emit('board-layout', {
      l: f(d.l, -1, 2), t: f(d.t, -1, 2), w: f(d.w, 0.05, 2), viewH: f(d.viewH, 50, 20000), top: f(d.top, 0, 20000),
      full: typeof d.full === 'boolean' ? d.full : undefined, from: socket.id
    });
  });
  socket.on('board-fs', ({ code, full }) => {
    if (!code) return;
    if (!socket.data.isHost) return;
    socket.to(String(code).toUpperCase()).emit('board-fs', {
      full: !!full,
      from: socket.id
    });
  });

  socket.on('leave-room', () => {
    leaveCurrentRoom(socket);
  });

  socket.on('end-class', ({ code }) => {
    const roomCode = String(code || socket.data.roomCode || '').toUpperCase();
    if (!roomCode) return;
    if (!socket.data.isHost || socket.data.roomCode !== roomCode) return;
    io.to(roomCode).emit('class-ended', { reason: 'The host ended this class.', code: roomCode });
    const room = socketRooms.get(roomCode);
    if (room) {
      room.forEach((_, id) => {
        const s = io.sockets.sockets.get(id);
        if (s) {
          try { s.leave(roomCode); } catch (e) {}
          s.data.roomCode = null;
        }
      });
      socketRooms.delete(roomCode);
      liveExtras.delete(roomCode);
    }
    try {
      if (typeof liveClasses !== 'undefined' && liveClasses.has(roomCode)) liveClasses.delete(roomCode);
      if (typeof deleteLiveClassFromDb === 'function') deleteLiveClassFromDb(roomCode);
      if (typeof closeClassHistory === 'function') closeClassHistory(roomCode);
    } catch (e) { console.error('end-class', e.message); }
    console.log('Class ended by host:', roomCode);
  });

  socket.on('board-bg', ({ code, color }) => {
    const roomCode = String(code || socket.data.roomCode || '').toUpperCase();
    if (!roomCode || !socket.data.isHost) return;
    socket.to(roomCode).emit('board-bg', { color, code: roomCode });
  });

  // ===================== LIVE CLASS PLUS · chat, reactions, polls, captions, room controls =====================
  const lcpRoom = () => {
    const rc = socket.data.roomCode;
    if (!rc || !socketRooms.has(rc) || !socketRooms.get(rc).has(socket.id)) return null;
    return rc;
  };
  const lcpRate = (key, max, windowMs) => {
    const now = Date.now();
    const b = (socket.data._rl = socket.data._rl || {});
    const arr = (b[key] = (b[key] || []).filter((t) => now - t < windowMs));
    if (arr.length >= max) return false;
    arr.push(now);
    return true;
  };
  const lcpHostIds = (rc) => {
    const ids = [];
    const room = socketRooms.get(rc);
    if (room) room.forEach((info, id) => { if (info.isHost) ids.push(id); });
    return ids;
  };
  const lcpPublicMsg = (m, viewerId) => {
    const reacts = {};
    const mine = [];
    Object.keys(m.reacts || {}).forEach((e) => {
      const n = m.reacts[e].size;
      if (n) reacts[e] = n;
      if (viewerId && m.reacts[e].has(viewerId)) mine.push(e);
    });
    return {
      id: m.id, text: m.text, name: m.name, from: m.from, isHost: m.isHost,
      at: m.at, replyTo: m.replyTo || null, toHost: !!m.toHost, reacts, mine
    };
  };
  const lcpPublicPoll = (p, viewerId) => {
    if (!p) return null;
    const counts = p.opts.map(() => 0);
    p.votes.forEach((idx) => { if (counts[idx] != null) counts[idx]++; });
    return {
      id: p.id, q: p.q, opts: p.opts, open: p.open, counts,
      total: p.votes.size, mine: viewerId && p.votes.has(viewerId) ? p.votes.get(viewerId) : null
    };
  };
  const lcpState = (rc, viewerId) => {
    const x = getLiveExtras(rc);
    return { chatLocked: !!x.chatLocked, reactionsOff: !!x.reactionsOff, pinned: x.pinned || null };
  };

  socket.on('live-sync', () => {
    const rc = lcpRoom();
    if (!rc) return;
    const x = getLiveExtras(rc);
    const isHost = !!socket.data.isHost;
    const history = x.chat
      .filter((m) => !m.toHost || isHost || m.from === socket.id)
      .map((m) => lcpPublicMsg(m, socket.id));
    socket.emit('live-sync', {
      history, state: lcpState(rc), poll: lcpPublicPoll(x.poll, socket.id), startedAt: x.startedAt
    });
  });

  socket.on('live-chat', ({ text, replyTo, toHost }, ack) => {
    const rc = lcpRoom();
    if (!rc) return;
    const body = String(text || '').replace(/\s+\n/g, '\n').trim().slice(0, 1000);
    if (!body) return;
    if (!lcpRate('chat', 6, 5000)) { if (typeof ack === 'function') ack({ ok: false, reason: 'slow' }); return; }
    const x = getLiveExtras(rc);
    if (x.chatLocked && !socket.data.isHost && !toHost) {
      if (typeof ack === 'function') ack({ ok: false, reason: 'locked' });
      return;
    }
    let reply = null;
    if (replyTo) {
      const orig = x.chat.find((m) => m.id === String(replyTo));
      if (orig && (!orig.toHost || socket.data.isHost || orig.from === socket.id)) {
        reply = { id: orig.id, name: orig.name, text: orig.text.slice(0, 90) };
      }
    }
    const msg = {
      id: 'm' + (++x.seq) + '_' + Math.random().toString(36).slice(2, 6),
      text: body, name: socket.data.name || 'Participant', from: socket.id,
      isHost: !!socket.data.isHost, at: new Date().toISOString(),
      replyTo: reply, toHost: !!toHost && !socket.data.isHost, reacts: {}
    };
    x.chat.push(msg);
    if (x.chat.length > 200) x.chat.shift();
    if (msg.toHost) {
      const targets = new Set(lcpHostIds(rc));
      targets.add(socket.id);
      targets.forEach((id) => io.to(id).emit('live-chat', lcpPublicMsg(msg, id)));
    } else {
      const room = socketRooms.get(rc);
      if (room) room.forEach((_, id) => io.to(id).emit('live-chat', lcpPublicMsg(msg, id)));
    }
    if (typeof ack === 'function') ack({ ok: true, id: msg.id });
  });

  socket.on('live-chat-react', ({ msgId, emoji }) => {
    const rc = lcpRoom();
    if (!rc || !lcpRate('mreact', 12, 5000)) return;
    const e = String(emoji || '').slice(0, 8);
    if (!e) return;
    const x = getLiveExtras(rc);
    const m = x.chat.find((mm) => mm.id === String(msgId));
    if (!m) return;
    if (m.toHost && !socket.data.isHost && m.from !== socket.id) return;
    if (!m.reacts[e] && Object.keys(m.reacts).length >= 12) return;
    if (!m.reacts[e]) m.reacts[e] = new Set();
    if (m.reacts[e].has(socket.id)) m.reacts[e].delete(socket.id); else m.reacts[e].add(socket.id);
    const ids = m.toHost ? new Set([...lcpHostIds(rc), m.from]) : null;
    const room = socketRooms.get(rc);
    if (!room) return;
    Array.from(ids || room.keys()).forEach((id) => {
      io.to(id).emit('live-chat-update', lcpPublicMsg(m, id));
    });
  });

  socket.on('live-typing', ({ typing }) => {
    const rc = lcpRoom();
    if (!rc || !lcpRate('typing', 8, 4000)) return;
    socket.to(rc).emit('live-typing', { from: socket.id, name: socket.data.name, typing: !!typing });
  });

  socket.on('live-react', ({ emoji }) => {
    const rc = lcpRoom();
    if (!rc || !lcpRate('react', 10, 3000)) return;
    const x = getLiveExtras(rc);
    if (x.reactionsOff && !socket.data.isHost) return;
    const e = String(emoji || '').slice(0, 8);
    if (!e) return;
    io.to(rc).emit('live-react', { from: socket.id, name: socket.data.name, emoji: e });
  });

  socket.on('live-caption', ({ text, final }) => {
    const rc = lcpRoom();
    if (!rc || !socket.data.isHost || !lcpRate('cap', 12, 2000)) return;
    const t = String(text || '').slice(0, 300);
    if (!t) return;
    socket.to(rc).emit('live-caption', { name: socket.data.name, text: t, final: !!final });
  });

  socket.on('live-poll-vote', ({ pollId, idx }) => {
    const rc = lcpRoom();
    if (!rc || !lcpRate('vote', 6, 4000)) return;
    const x = getLiveExtras(rc);
    const p = x.poll;
    const i = parseInt(idx, 10);
    if (!p || !p.open || p.id !== String(pollId) || !(i >= 0 && i < p.opts.length)) return;
    p.votes.set(socket.id, i);
    const room = socketRooms.get(rc);
    if (room) room.forEach((_, id) => io.to(id).emit('live-poll', lcpPublicPoll(p, id)));
  });

  socket.on('live-room-ctl', ({ action, value, msgId, poll }) => {
    const rc = lcpRoom();
    if (!rc || !socket.data.isHost) return;
    const x = getLiveExtras(rc);
    const pushState = () => io.to(rc).emit('live-room-state', lcpState(rc));
    if (action === 'chat-lock') { x.chatLocked = !!value; pushState(); }
    else if (action === 'reactions-off') { x.reactionsOff = !!value; pushState(); }
    else if (action === 'mute-all') {
      const room = socketRooms.get(rc);
      if (room) room.forEach((info, id) => {
        if (!info.isHost) { info.mic = false; io.to(id).emit('host-control', { action: 'mic', value: false, from: socket.id }); }
      });
    }
    else if (action === 'pin') {
      const m = x.chat.find((mm) => mm.id === String(msgId) && !mm.toHost);
      x.pinned = m ? { id: m.id, name: m.name, text: m.text } : null;
      pushState();
    }
    else if (action === 'poll-start') {
      const q = String((poll && poll.q) || '').trim().slice(0, 200);
      const opts = (Array.isArray(poll && poll.opts) ? poll.opts : [])
        .map((o) => String(o || '').trim().slice(0, 80)).filter(Boolean).slice(0, 6);
      if (!q || opts.length < 2) return;
      x.poll = { id: 'p' + Date.now().toString(36), q, opts, open: true, votes: new Map() };
      const room = socketRooms.get(rc);
      if (room) room.forEach((_, id) => io.to(id).emit('live-poll', lcpPublicPoll(x.poll, id)));
    }
    else if (action === 'poll-end' && x.poll) {
      x.poll.open = false;
      const room = socketRooms.get(rc);
      if (room) room.forEach((_, id) => io.to(id).emit('live-poll', lcpPublicPoll(x.poll, id)));
    }
    else if (action === 'poll-clear') {
      x.poll = null;
      io.to(rc).emit('live-poll', null);
    }
  });

  socket.on('live-ping', (_, ack) => { if (typeof ack === 'function') ack(Date.now()); });

  socket.on('disconnect', () => {
    leaveCurrentRoom(socket);
    console.log('Socket disconnected:', socket.id);
  });
});

function emitRoster(roomCode) {
  const room = socketRooms.get(roomCode);
  if (!room) return;
  const members = [];
  room.forEach((info, id) => {
    members.push({
      id,
      name: info.name,
      isHost: info.isHost,
      email: info.email,
      username: info.username,
      userId: info.userId,
      mic: info.mic !== false,
      cam: info.cam !== false
    });
  });
  const count = room.size;
  room.forEach((info, id) => {
    io.to(id).emit('room-roster', info.isHost ? { count, members, code: roomCode } : { count, code: roomCode });
  });
}

function leaveCurrentRoom(socket) {
  const roomCode = socket.data.roomCode;
  if (!roomCode) return;
  const room = socketRooms.get(roomCode);
  let count = 0;
  const members = [];
  if (room) {
    room.delete(socket.id);
    count = room.size;
    room.forEach((info, id) => {
      members.push({
        id,
        name: info.name,
        isHost: info.isHost,
        email: info.email,
        username: info.username,
        userId: info.userId
      });
    });
    if (room.size === 0) socketRooms.delete(roomCode);
  }
  socket.to(roomCode).emit('user-left', { id: socket.id, name: socket.data.name, count });
  emitRoster(roomCode);
  socket.leave(roomCode);
  socket.data.roomCode = null;
}


app.get('/api/gallery/:name', (req, res) => {
  const name = req.params.name;
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
    return res.status(400).json({ msg: 'Invalid gallery name' });
  }

  const dir = path.join(__dirname, 'public', name);
  const imageExt = /\.(jpe?g|png|webp|gif|avif)$/i;

  try {
    if (!fs.existsSync(dir)) return res.json([]);
    const files = fs.readdirSync(dir)
      .filter(f => imageExt.test(f))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    return res.json(files.map(f => `/${name}/${f}`));
  } catch (err) {
    console.error('Gallery list error:', err);
    return res.status(500).json({ msg: 'Failed to list gallery' });
  }
});




// ===================== PERFORMANCE CERTIFICATES (Supabase json_documents) =====================
const CERT_FILE = 'certificates.json';
const CERT_HMAC_SECRET = process.env.CERT_HMAC_SECRET || (JWT_SECRET + ':NOA-CERT-v1');

function readCerts() {
  try {
    const data = readJson(CERT_FILE);
    if (!data.certificates) data.certificates = {};
    return data;
  } catch (e) {
    return { certificates: {} };
  }
}
function writeCerts(data) {
  writeJson(CERT_FILE, data || { certificates: {} });
}

function bandFromPct(pct) {
  const p = Number(pct) || 0;
  if (p >= 95) return 'Outstanding';
  if (p >= 85) return 'Excellent';
  if (p >= 70) return 'Good';
  if (p >= 50) return 'Average';
  return 'Needs Improvement';
}

/** Canonical string of claims — any change breaks the signature */
function canonicalizeCertClaims(claims) {
  return JSON.stringify(claims, Object.keys(claims).sort());
}

function signCertClaims(claims) {
  const body = canonicalizeCertClaims(claims);
  const signature = crypto.createHmac('sha256', CERT_HMAC_SECRET).update(body).digest('hex');
  const contentHash = crypto.createHash('sha256').update(body).digest('hex');
  return { signature, contentHash, body };
}

function verifyCertRecord(record) {
  if (!record || !record.claims || !record.signature) {
    return { ok: false, reason: 'Missing signature block' };
  }
  const { signature, contentHash } = signCertClaims(record.claims);
  const sigOk = crypto.timingSafeEqual
    ? (record.signature.length === signature.length &&
       crypto.timingSafeEqual(Buffer.from(record.signature, 'hex'), Buffer.from(signature, 'hex')))
    : record.signature === signature;
  const hashOk = record.contentHash === contentHash;
  if (!sigOk || !hashOk) return { ok: false, reason: 'Signature mismatch — certificate may be forged or altered' };
  return { ok: true, reason: 'Valid' };
}

function publicCertView(record, req) {
  const host = req.get('x-forwarded-host') || req.get('host') || 'localhost';
  const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
  const verifyUrl = `${proto}://${host}/certificate.html?v=${encodeURIComponent(record.serial)}`;
  const v = verifyCertRecord(record);
  return {
    token: record.serial,
    serial: record.serial,
    issuedAt: record.claims.issuedAt,
    issuedAtIso: record.claims.issuedAtIso,
    student: record.claims.student,
    scores: record.claims.scores,
    subjectSummaries: record.claims.subjectSummaries || [],
    overall: record.claims.overall,
    band: record.claims.band,
    algorithm: record.algorithm,
    contentHash: record.contentHash,
    signature: record.signature,
    signatureShort: (record.signature || '').slice(0, 16) + '…' + (record.signature || '').slice(-8),
    issuer: record.claims.issuer,
    version: record.claims.version,
    verifyUrl,
    verified: v.ok,
    verifyStatus: v.reason,
    securityNote: 'This document is digitally signed with HMAC-SHA256. Altering name, scores, or dates invalidates the signature. Verify only via the official NOA URL.'
  };
}

function buildCertificateForStudent(studentRow) {
  if (!studentRow) return null;
  const scoresRaw = usersDb.prepare(`
    SELECT subject, score, supposed_score, percentage, assessed_at, grade
    FROM assessments
    WHERE student_id = ? OR lower(student_name) = lower(?)
    ORDER BY assessed_at DESC
  `).all(studentRow.id, studentRow.name || studentRow.username || '');

  const scores = scoresRaw.slice(0, 80).map(s => ({
    subject: s.subject,
    score: s.score,
    supposed_score: s.supposed_score,
    percentage: s.percentage,
    assessed_at: s.assessed_at,
    grade: s.grade,
    band: bandFromPct(s.percentage)
  }));

  // Overall score per subject (average of all attempts for that subject)
  const bySubject = {};
  scores.forEach(s => {
    const key = String(s.subject || 'General').trim() || 'General';
    if (!bySubject[key]) {
      bySubject[key] = { subject: key, sum: 0, count: 0, best: 0, lastDate: '', scores: [], supposedSum: 0, rawSum: 0 };
    }
    const pct = Number(s.percentage) || 0;
    const row = bySubject[key];
    row.sum += pct;
    row.count += 1;
    row.rawSum += Number(s.score) || 0;
    row.supposedSum += Number(s.supposed_score) || 0;
    if (pct > row.best) row.best = pct;
    if (!row.lastDate || String(s.assessed_at || '') > row.lastDate) row.lastDate = s.assessed_at || '';
  });
  const subjectSummaries = Object.keys(bySubject)
    .map(k => {
      const r = bySubject[k];
      const overallPct = Math.round((r.sum / r.count) * 10) / 10;
      return {
        subject: r.subject,
        attempts: r.count,
        overall: overallPct,
        best: r.best,
        lastDate: r.lastDate,
        totalScore: Math.round(r.rawSum * 10) / 10,
        totalOutOf: Math.round(r.supposedSum * 10) / 10,
        band: bandFromPct(overallPct)
      };
    })
    .sort((a, b) => (b.overall || 0) - (a.overall || 0));

  const pcts = scores.map(s => Number(s.percentage) || 0);
  const overall = pcts.length ? Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length) : 0;
  const issuedAtIso = new Date().toISOString();
  const issuedAt = issuedAtIso.split('T')[0];

  // High-entropy serial (not guessable from student id alone)
  const serial = 'NOA-CERT-' + crypto.randomBytes(12).toString('hex').toUpperCase();

  const claims = {
    version: 2,
    issuer: 'Nigeria Olympiad Academy (NOA)',
    serial,
    issuedAt,
    issuedAtIso,
    student: {
      id: studentRow.id,
      name: studentRow.name,
      username: studentRow.username,
      email: studentRow.email,
      school: studentRow.school,
      grade: studentRow.grade
    },
    scores,
    subjectSummaries,
    overall,
    band: bandFromPct(overall),
    scoreFingerprint: crypto
      .createHash('sha256')
      .update(JSON.stringify({ scores, subjectSummaries }))
      .digest('hex')
  };

  const { signature, contentHash } = signCertClaims(claims);
  const record = {
    serial,
    algorithm: 'HMAC-SHA256',
    contentHash,
    signature,
    claims,
    createdAt: issuedAtIso
  };

  const store = readCerts();
  store.certificates = store.certificates || {};
  store.certificates[serial] = record;
  store.certificates['latest:' + studentRow.id] = serial;
  writeCerts(store);
  return record;
}



// ===================== STAFF-OWNED STUDENTS =====================
app.get('/api/staff/students/template', (req, res) => {
  const csv = 'NAME,GRADE,EMAIL,PHONE,SCHOOL,USERNAME,PASSWORD\nAda Obi,Grade 7,ada@example.com,08012345678,Example College,adaobi,StudentPass1\nChidi Okeke,Grade 8,chidi@example.com,08087654321,Green School,chidiokeke,SecurePass9\n';
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="staff_students_template.csv"');
  return res.send(csv);
});

app.get('/api/staff/students', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!isStaffLikeRole(decoded) && !isAdminLikeRole(decoded)) {
      return res.status(403).json({ msg: 'Staff only' });
    }
    ensureStaffFollowsTable();
    let rows;
    if (isAdminLikeRole(decoded) && !isStaffLikeRole(decoded)) {
      rows = usersDb.prepare(
        `SELECT id, name, username, email, phone, school, grade, owner_staff_id, joined FROM users WHERE role = 'student' ORDER BY name`
      ).all();
    } else {
      const sid = resolveStaffDbId(decoded);
      if (!sid) return res.json([]);
      // Students added by this staff OR students who follow this staff
      rows = usersDb.prepare(`
        SELECT id, name, username, email, phone, school, grade, owner_staff_id, joined,
          CASE WHEN owner_staff_id = ? THEN 'added' WHEN owner_staff_id IN (${qMarks(staffScopeIds(sid).length)}) THEN 'costaff' ELSE 'follower' END AS link,
          (SELECT name FROM users x WHERE x.id = users.owner_staff_id) AS owner_name
        FROM users
        WHERE role = 'student'
          AND (
            owner_staff_id IN (${qMarks(staffScopeIds(sid).length)})
            OR id IN (SELECT student_id FROM staff_follows WHERE staff_id IN (${qMarks(staffScopeIds(sid).length)}))
          )
        ORDER BY name COLLATE NOCASE
      `).all(sid, ...staffScopeIds(sid), ...staffScopeIds(sid), ...staffScopeIds(sid));
    }
    return res.json(rows);
  } catch (e) {
    console.error('staff/students', e);
    return res.status(401).json({ msg: 'Invalid token' });
  }
});

app.post('/api/staff/students', async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!isStaffLikeRole(decoded) && !isAdminLikeRole(decoded)) {
      return res.status(403).json({ msg: 'Only staff can add students to their platform' });
    }
    const sid = resolveStaffDbId(decoded);
    if (!sid && isStaffLikeRole(decoded)) {
      return res.status(400).json({ msg: 'Staff profile not found in users table. Use a staff account registered on the platform.' });
    }
    if (sid && isCoStaffUser(sid)) return res.status(403).json({ msg: 'Co-staff accounts cannot add students.' });
    const ownerId = sid || resolveStaffDbId(decoded);
    const { name, grade, email, phone, school, username, password } = req.body || {};
    if (!(name || '').trim() || !(email || '').trim()) {
      return res.status(400).json({ msg: 'Name and email are required' });
    }
    if (!(username || '').trim()) {
      return res.status(400).json({ msg: 'Username is required for student login' });
    }
    if (!(password || '').trim() || String(password).length < 6) {
      return res.status(400).json({ msg: 'Password is required (min 6 characters)' });
    }
    const emailNorm = String(email).trim().toLowerCase();
    const usernameNorm = String(username).trim().toLowerCase().replace(/\s+/g, '');
    const existingEmail = usersDb.prepare(`SELECT id FROM users WHERE lower(email) = ?`).get(emailNorm);
    if (existingEmail) return res.status(409).json({ msg: 'A user with this email already exists' });
    const existingUser = usersDb.prepare(`SELECT id FROM users WHERE lower(username) = ?`).get(usernameNorm);
    if (existingUser) return res.status(409).json({ msg: 'Username already taken' });

    const hash = await bcrypt.hash(String(password).trim(), 10);
    const joined = new Date().toISOString().slice(0, 10);
    const info = usersDb.prepare(`
      INSERT INTO users (username, email, password, name, school, role, bio, image, joined, grade, owner_staff_id, phone)
      VALUES (?, ?, ?, ?, ?, 'student', '', '', ?, ?, ?, ?)
    `).run(
      usernameNorm,
      emailNorm,
      hash,
      String(name).trim(),
      String(school || 'Not specified').trim(),
      joined,
      String(grade || '').trim(),
      ownerId || null,
      String(phone || '').trim()
    );
    return res.status(201).json({
      msg: 'Student added to your platform',
      student: {
        id: info.lastInsertRowid,
        name: String(name).trim(),
        email: emailNorm,
        username: usernameNorm,
        grade: String(grade || '').trim(),
        phone: String(phone || '').trim(),
        school: String(school || '').trim()
      }
    });
  } catch (err) {
    console.error('add staff student', err);
    return res.status(500).json({ msg: err.message });
  }
});

app.post('/api/staff/students/csv', upload.single('file'), async (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!isStaffLikeRole(decoded) && !isAdminLikeRole(decoded)) {
      return res.status(403).json({ msg: 'Staff only' });
    }
    const sid = resolveStaffDbId(decoded);
    if (!sid && isStaffLikeRole(decoded)) {
      return res.status(400).json({ msg: 'Staff profile not found' });
    }
    if (sid && isCoStaffUser(sid)) return res.status(403).json({ msg: 'Co-staff accounts cannot add students.' });
    if (!req.file) return res.status(400).json({ msg: 'CSV file required' });
    const text = req.file.buffer ? req.file.buffer.toString('utf8') : fs.readFileSync(req.file.path, 'utf8');
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) return res.status(400).json({ msg: 'CSV has no data rows' });
    const header = lines[0].toLowerCase();
    if (!header.includes('name') || !header.includes('email') || !header.includes('username') || !header.includes('password')) {
      return res.status(400).json({ msg: 'CSV must include NAME, EMAIL, USERNAME and PASSWORD columns' });
    }
    const cols = lines[0].split(',').map(c => c.trim().toLowerCase().replace(/^"|"$/g, ''));
    const idx = (key) => cols.findIndex(c => c === key || c === key + 's' || c.includes(key));
    const iName = idx('name');
    const iGrade = idx('grade');
    const iEmail = idx('email');
    const iPhone = idx('phone');
    const iSchool = idx('school');
    const iUser = cols.findIndex(c => c === 'username' || c === 'user name' || c === 'user');
    const iPass = cols.findIndex(c => c === 'password' || c === 'pass');
    let added = 0, skipped = 0;
    const created = [];
    for (let i = 1; i < lines.length; i++) {
      const parts = lines[i].match(/("([^"]|"")*"|[^,]*)/g).map(p => p.replace(/^"|"$/g, '').replace(/""/g, '"').trim());
      const name = parts[iName] || '';
      const email = (parts[iEmail] || '').toLowerCase();
      const usernameRaw = iUser >= 0 ? (parts[iUser] || '') : '';
      const passwordRaw = iPass >= 0 ? (parts[iPass] || '') : '';
      if (!name || !email || !usernameRaw || !passwordRaw) { skipped++; continue; }
      if (String(passwordRaw).length < 6) { skipped++; continue; }
      const username = String(usernameRaw).trim().toLowerCase().replace(/\s+/g, '');
      if (usersDb.prepare(`SELECT id FROM users WHERE lower(email) = ?`).get(email)) { skipped++; continue; }
      if (usersDb.prepare(`SELECT id FROM users WHERE lower(username) = ?`).get(username)) { skipped++; continue; }
      const grade = iGrade >= 0 ? (parts[iGrade] || '') : '';
      const phone = iPhone >= 0 ? (parts[iPhone] || '') : '';
      const school = iSchool >= 0 ? (parts[iSchool] || 'Not specified') : 'Not specified';
      const hash = await bcrypt.hash(String(passwordRaw).trim(), 10);
      const joined = new Date().toISOString().slice(0, 10);
      const info = usersDb.prepare(`
        INSERT INTO users (username, email, password, name, school, role, bio, image, joined, grade, owner_staff_id, phone)
        VALUES (?, ?, ?, ?, ?, 'student', '', '', ?, ?, ?, ?)
      `).run(username, email, hash, name, school, joined, grade, sid || null, phone);
      added++;
      created.push({ id: info.lastInsertRowid, name, email, username });
    }
    return res.json({ msg: `Added ${added} student(s), skipped ${skipped}`, added, skipped, created });
  } catch (err) {
    console.error('staff csv', err);
    return res.status(500).json({ msg: err.message });
  }
});


app.get('/api/certificate/students', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const role = String(decoded.role || '').toLowerCase();
    const ok = role === 'super_admin' || role === 'admin' || role === 'moderator' || role === 'staff' || decoded.type === 'admin';
    if (!ok) return res.status(403).json({ msg: 'Staff or admin only' });

    const q = (req.query.q || '').trim().toLowerCase();
    const school = (req.query.school || '').trim().toLowerCase();
    const grade = (req.query.grade || '').trim().toLowerCase();

    let sql = `SELECT id, name, username, email, school, grade, owner_staff_id FROM users WHERE role = 'student'`;
    const params = [];
    if (role === 'staff') {
      ensureStaffFollowsTable();
      const sid = resolveStaffDbId(decoded);
      if (sid) {
        const sc = staffScopeIds(sid), ph = qMarks(sc.length);
        sql += ` AND (
          owner_staff_id IN (${ph})
          OR id IN (SELECT student_id FROM staff_follows WHERE staff_id IN (${ph}))
        )`;
        params.push(...sc, ...sc);
      } else sql += ` AND 0`;
    }
    sql += ` ORDER BY name`;
    let rows = usersDb.prepare(sql).all(...params);

    if (q) {
      rows = rows.filter(r =>
        String(r.name || '').toLowerCase().includes(q) ||
        String(r.username || '').toLowerCase().includes(q) ||
        String(r.email || '').toLowerCase().includes(q)
      );
    }
    if (school) rows = rows.filter(r => String(r.school || '').toLowerCase().includes(school));
    if (grade) rows = rows.filter(r => String(r.grade || '').toLowerCase() === grade || String(r.grade || '').toLowerCase().includes(grade));
    return res.json(rows.slice(0, 300));
  } catch (err) {
    return res.status(401).json({ msg: 'Invalid token' });
  }
});

app.get('/api/certificate/for-student/:id', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const role = String(decoded.role || '').toLowerCase();
    const ok = role === 'super_admin' || role === 'admin' || role === 'moderator' || role === 'staff' || decoded.type === 'admin' ||
      (decoded.type !== 'admin' && String(decoded.id) === String(req.params.id));
    if (!ok) return res.status(403).json({ msg: 'Not allowed' });

    const student = usersDb.prepare(
      `SELECT id, name, username, email, school, grade FROM users WHERE id = ? AND role = 'student'`
    ).get(req.params.id);
    if (!student) return res.status(404).json({ msg: 'Student not found' });
    const record = buildCertificateForStudent(student);
    return res.json(publicCertView(record, req));
  } catch (err) {
    return res.status(401).json({ msg: 'Invalid token' });
  }
});



app.post('/api/certificate/bulk-zip', express.json({ limit: '2mb' }), (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const role = String(decoded.role || '').toLowerCase();
    const ok = role === 'super_admin' || role === 'admin' || role === 'moderator' || role === 'staff' || decoded.type === 'admin';
    if (!ok) return res.status(403).json({ msg: 'Staff or admin only' });

    let ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    if (!ids.length) return res.status(400).json({ msg: 'No student ids' });
    ids = ids.slice(0, 100);

    const staffId = role === 'staff' ? resolveStaffDbId(decoded) : null;
    const files = [];
    for (const id of ids) {
      const student = usersDb.prepare(
        `SELECT id, name, username, email, school, grade, owner_staff_id FROM users WHERE id = ? AND role = 'student'`
      ).get(id);
      if (!student) continue;
      if (staffId) {
        ensureStaffFollowsTable();
        const scopeIds = staffScopeIds(staffId);
        const linked =
          scopeIds.includes(Number(student.owner_staff_id)) ||
          !!usersDb.prepare(
            `SELECT 1 FROM staff_follows WHERE staff_id IN (${qMarks(scopeIds.length)}) AND student_id = ?`
          ).get(...scopeIds, student.id);
        if (!linked) continue;
      }
      const record = buildCertificateForStudent(student);
      const view = publicCertView(record, req);
      const safeName = String(student.name || student.username || 'student').replace(/[^a-z0-9_-]+/gi, '_').slice(0, 40);
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Certificate - ${safeName}</title></head><body>
<h1>NOA Performance Certificate</h1>
<p><strong>${student.name}</strong> (${student.email || ''})</p>
<p>School: ${student.school || '—'} · Grade: ${student.grade || '—'}</p>
<p>Overall: ${view.overall}% · Band: ${(view.band && view.band.label) || ''}</p>
<p>Serial: ${view.serial || ''}</p>
<p>Verify: ${view.verifyUrl || ''}</p>
<table border="1" cellpadding="6" cellspacing="0"><tr><th>Subject</th><th>Score</th><th>%</th><th>Date</th></tr>
${(view.scores || []).map(r => `<tr><td>${r.subject||''}</td><td>${r.score}/${r.supposed_score}</td><td>${r.percentage}</td><td>${r.assessed_at||''}</td></tr>`).join('')}
</table>
</body></html>`;
      files.push({ name: `certificate_${safeName}_${student.id}.html`, content: html });
    }
    if (!files.length) return res.status(404).json({ msg: 'No certificates generated' });

    // Minimal ZIP (store only) without external deps
    function crc32(buf) {
      let c = ~0;
      for (let i = 0; i < buf.length; i++) {
        c ^= buf[i];
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
      }
      return ~c >>> 0;
    }
    function u16(n) { const b = Buffer.alloc(2); b.writeUInt16LE(n, 0); return b; }
    function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n, 0); return b; }
    const parts = [];
    const central = [];
    let offset = 0;
    for (const f of files) {
      const nameBuf = Buffer.from(f.name, 'utf8');
      const data = Buffer.from(f.content, 'utf8');
      const crc = crc32(data);
      const local = Buffer.concat([
        u32(0x04034b50), u16(20), u16(0), u16(0), u16(0), u16(0),
        u32(crc), u32(data.length), u32(data.length), u16(nameBuf.length), u16(0),
        nameBuf, data
      ]);
      parts.push(local);
      const cen = Buffer.concat([
        u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(0), u16(0),
        u32(crc), u32(data.length), u32(data.length), u16(nameBuf.length), u16(0), u16(0),
        u16(0), u16(0), u32(0), u32(offset), nameBuf
      ]);
      central.push(cen);
      offset += local.length;
    }
    const centralBuf = Buffer.concat(central);
    const end = Buffer.concat([
      u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length),
      u32(centralBuf.length), u32(offset), u16(0)
    ]);
    const zip = Buffer.concat(parts.concat([centralBuf, end]));
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="NOA_certificates.zip"');
    return res.send(zip);
  } catch (err) {
    console.error('bulk-zip', err);
    return res.status(500).json({ msg: err.message });
  }
});


app.get('/api/certificate/me', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    let student = null;
    if (decoded.id && decoded.type !== 'admin') {
      student = usersDb.prepare(
        `SELECT id, name, username, email, school, grade FROM users WHERE id = ?`
      ).get(decoded.id);
    }
    if (!student && decoded.username) {
      student = usersDb.prepare(
        `SELECT id, name, username, email, school, grade FROM users WHERE username = ? OR email = ?`
      ).get(decoded.username, decoded.username);
    }
    if (!student) return res.status(404).json({ msg: 'Student profile not found' });

    const record = buildCertificateForStudent(student);
    return res.json(publicCertView(record, req));
  } catch (err) {
    return res.status(401).json({ msg: 'Invalid token' });
  }
});

app.get('/api/certificate/:token', (req, res) => {
  try {
    const store = readCerts();
    const record = (store.certificates || {})[req.params.token];
    if (!record || !record.claims) {
      return res.status(404).json({ msg: 'Certificate not found. Forged or unknown serial.' });
    }
    const view = publicCertView(record, req);
    if (!view.verified) {
      return res.status(422).json({
        msg: view.verifyStatus,
        verified: false,
        serial: view.serial
      });
    }
    return res.json(view);
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

/** Explicit verify endpoint for scanners / auditors */
app.post('/api/certificate/verify', (req, res) => {
  try {
    const serial = (req.body && req.body.serial) || (req.body && req.body.token);
    if (!serial) return res.status(400).json({ msg: 'serial required' });
    const store = readCerts();
    const record = (store.certificates || {})[serial];
    if (!record) return res.status(404).json({ verified: false, msg: 'Unknown serial' });
    const v = verifyCertRecord(record);
    return res.json({
      verified: v.ok,
      status: v.reason,
      serial: record.serial,
      contentHash: record.contentHash,
      algorithm: record.algorithm,
      studentName: record.claims?.student?.name,
      overall: record.claims?.overall,
      issuedAt: record.claims?.issuedAt
    });
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});



// ===================== GROUP / CHANNEL MESSAGES =====================
function ensureStaffChannel(staffId, staffName) {
  let ch = usersDb.prepare(
    `SELECT * FROM msg_channels WHERE type = 'staff' AND owner_id = ?`
  ).get(staffId);
  if (ch) return ch;
  const title = (staffName || 'Staff') + "'s Message";
  const info = usersDb.prepare(`
    INSERT INTO msg_channels (type, owner_id, owner_name, title, closed, created_by, created_by_role)
    VALUES ('staff', ?, ?, ?, 0, ?, 'staff')
  `).run(staffId, staffName || 'Staff', title, staffId);
  return usersDb.prepare(`SELECT * FROM msg_channels WHERE id = ?`).get(info.lastInsertRowid);
}

/** Staff whose message rooms a student can see: owner staff + all followed staff */
function getStudentVisibleStaffIds(studentId) {
  const ids = new Set();
  try {
    const st = usersDb.prepare(`SELECT owner_staff_id FROM users WHERE id = ?`).get(studentId);
    if (st && st.owner_staff_id) ids.add(Number(st.owner_staff_id));
  } catch (e) {}
  try {
    ensureStaffFollowsTable();
    usersDb.prepare(`SELECT staff_id FROM staff_follows WHERE student_id = ?`)
      .all(studentId)
      .forEach(r => {
        if (r && r.staff_id) ids.add(Number(r.staff_id));
      });
  } catch (e) {}
  return [...ids].filter(id => Number.isFinite(id) && id > 0);
}

function studentCanSeeStaffChannel(studentId, staffOwnerId) {
  const sid = Number(staffOwnerId);
  if (!sid) return false;
  return getStudentVisibleStaffIds(studentId).includes(sid);
}

function userInLiveClassWithHost(userId, hostOwnerId) {
  if (userId == null || hostOwnerId == null) return false;
  const uid = String(userId);
  const hid = String(hostOwnerId);
  for (const [code, room] of liveClasses.entries()) {
    if (!room || String(room.hostId) !== hid) continue;
    // Anyone joined the socket room with this host
    const members = socketRooms.get(code);
    if (!members) continue;
    for (const [, m] of members.entries()) {
      if (m && String(m.userId || '') === uid) return true;
    }
  }
  return false;
}

function canAccessChannel(decoded, channel) {
  if (!decoded || !channel) return false;
  const role = String(decoded.role || '').toLowerCase();
  if (role === 'super_admin' || role === 'admin' || role === 'moderator' || decoded.type === 'admin') {
    return true;
  }
  if (channel.type === 'broadcast' && !channel.closed) return true;
  if (channel.type === 'broadcast' && channel.closed) {
    return role === 'super_admin' || role === 'admin' || role === 'moderator';
  }
  if (channel.type === 'staff') {
    if (role === 'staff') {
      const selfId = resolveStaffDbId(decoded) || decoded.id;
      if (Number(selfId) === Number(channel.owner_id)) return true;
      // Staff participant in a live class with this host may message them
      if (userInLiveClassWithHost(selfId, channel.owner_id)) return true;
      return false;
    }
    if (role === 'student') {
      // See channel while following that staff (or assigned owner_staff_id)
      if (studentCanSeeStaffChannel(decoded.id, channel.owner_id)) return true;
      // Or while attending a live class hosted by this staff
      if (userInLiveClassWithHost(decoded.id, channel.owner_id)) return true;
      return false;
    }
  }
  return false;
}

/** Host message channel for a live class — accessible to participants in that class */
app.get('/api/messages/class-host-channel', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const ownerId = Number(req.query.ownerId || 0);
    const code = String(req.query.code || '').toUpperCase();
    if (!ownerId) return res.status(400).json({ msg: 'ownerId required' });
    let allowed = canAccessChannel(decoded, { type: 'staff', owner_id: ownerId, closed: 0 });
    if (!allowed && code && liveClasses.has(code)) {
      const room = liveClasses.get(code);
      if (room && String(room.hostId) === String(ownerId)) {
        // Participant of this live class may open the host's message channel
        const members = socketRooms.get(code);
        const uid = String(decoded.id || decoded.userId || '');
        if (members) {
          for (const [, m] of members.entries()) {
            if (m && String(m.userId || '') === uid) { allowed = true; break; }
          }
        }
        if (String(room.hostId) === uid) allowed = true;
      }
    }
    if (!allowed && String(decoded.id) === String(ownerId)) allowed = true;
    if (!allowed) return res.status(403).json({ msg: 'Not allowed' });
    const hostRow = usersDb.prepare(`SELECT id, name, username FROM users WHERE id = ?`).get(ownerId);
    const ch = ensureStaffChannel(ownerId, (hostRow && (hostRow.name || hostRow.username)) || 'Host');
    return res.json({
      id: ch.id,
      title: ch.title,
      owner_id: ch.owner_id,
      owner_name: ch.owner_name,
      type: ch.type
    });
  } catch (err) {
    return res.status(401).json({ msg: 'Invalid token' });
  }
});

app.get('/api/messages/channels', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const role = String(decoded.role || '').toLowerCase();
    let list = [];

    if (role === 'super_admin' || role === 'admin' || role === 'moderator' || decoded.type === 'admin') {
      // All staff channels + broadcasts
      const staffUsers = usersDb.prepare(`SELECT id, name, username FROM users WHERE role = 'staff'`).all();
      for (const su of staffUsers) {
        const ch = ensureStaffChannel(su.id, su.name || su.username);
        list.push(ch);
      }
      const broadcasts = usersDb.prepare(
        `SELECT * FROM msg_channels WHERE type = 'broadcast' ORDER BY id DESC`
      ).all();
      list = list.concat(broadcasts);
    } else if (role === 'staff') {
      const sid = resolveStaffDbId(decoded) || decoded.id;
      const name = decoded.username;
      const row = usersDb.prepare(`SELECT name FROM users WHERE id = ?`).get(sid);
      const ch = ensureStaffChannel(sid, (row && row.name) || name);
      list.push(ch);
      const broadcasts = usersDb.prepare(
        `SELECT * FROM msg_channels WHERE type = 'broadcast' AND closed = 0 ORDER BY id DESC`
      ).all();
      list = list.concat(broadcasts);
    } else {
      // student: channels for every staff they follow + their owner staff
      const visibleStaffIds = getStudentVisibleStaffIds(decoded.id);
      for (const sid of visibleStaffIds) {
        const staff = usersDb.prepare(
          `SELECT id, name, username FROM users WHERE id = ? AND lower(role) = 'staff'`
        ).get(sid);
        if (staff) {
          list.push(ensureStaffChannel(staff.id, staff.name || staff.username));
        }
      }
      const broadcasts = usersDb.prepare(
        `SELECT * FROM msg_channels WHERE type = 'broadcast' AND closed = 0 ORDER BY id DESC`
      ).all();
      list = list.concat(broadcasts);
    }

    // Deduplicate channels by id (same staff channel must never appear twice)
    const seen = new Set();
    list = list.filter(ch => {
      if (!ch || ch.id == null) return false;
      const key = String(ch.id);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    // Stable user key (never mix admin:/u: prefixes)
    const userKey = decoded.id != null
      ? 'u:' + String(decoded.id)
      : 'u:' + String(decoded.username || 'anon');

    // Real messages only (body or attachment) — excludes empty ghost rows
    const countStmt = usersDb.prepare(`
      SELECT COUNT(1) AS c FROM msg_messages
      WHERE channel_id = ?
        AND (
          length(trim(COALESCE(body, ''))) > 0
          OR length(trim(COALESCE(attachment_url, ''))) > 0
        )
    `);
    const lastStmt = usersDb.prepare(`
      SELECT id, body, sender_name, created_at FROM msg_messages
      WHERE channel_id = ?
        AND (
          length(trim(COALESCE(body, ''))) > 0
          OR length(trim(COALESCE(attachment_url, ''))) > 0
        )
      ORDER BY id DESC LIMIT 1
    `);
    const unreadStmt = usersDb.prepare(`
      SELECT COUNT(1) AS c FROM msg_messages
      WHERE channel_id = ? AND id > ?
        AND (
          length(trim(COALESCE(body, ''))) > 0
          OR length(trim(COALESCE(attachment_url, ''))) > 0
        )
    `);
    const readStmt = usersDb.prepare(
      `SELECT last_read_id FROM msg_channel_reads WHERE user_key = ? AND channel_id = ?`
    );

    const enriched = list.map(ch => {
      const last = lastStmt.get(ch.id);
      const cntRow = countStmt.get(ch.id);
      const messageCount = Number(cntRow && cntRow.c) || 0;
      const readRow = readStmt.get(userKey, ch.id);
      const lastRead = Number(readRow && readRow.last_read_id) || 0;
      const unreadRow = unreadStmt.get(ch.id, lastRead);
      const unread = Number(unreadRow && unreadRow.c) || 0;
      return {
        id: ch.id,
        type: ch.type,
        owner_id: ch.owner_id,
        owner_name: ch.owner_name,
        title: ch.title,
        closed: !!ch.closed,
        created_at: ch.created_at,
        messageCount,
        unreadCount: unread,
        hasUnread: unread > 0,
        lastMessage: last || null,
        lastActivityAt: (last && last.created_at) || ch.created_at || ''
      };
    });

    // Latest activity first (admins, moderators, and everyone)
    enriched.sort((a, b) => {
      const ta = Date.parse(a.lastActivityAt || '') || 0;
      const tb = Date.parse(b.lastActivityAt || '') || 0;
      if (tb !== ta) return tb - ta;
      return (Number(b.id) || 0) - (Number(a.id) || 0);
    });

    return res.json(enriched);
  } catch (err) {
    return res.status(401).json({ msg: 'Invalid token' });
  }
});

app.post('/api/messages/channels', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const role = String(decoded.role || '').toLowerCase();
    if (!(role === 'super_admin' || role === 'admin' || role === 'moderator' || decoded.type === 'admin')) {
      return res.status(403).json({ msg: 'Only admins and moderators can create platform-wide messages' });
    }
    const title = String((req.body && req.body.title) || 'Platform Announcement').trim() || 'Platform Announcement';
    const info = usersDb.prepare(`
      INSERT INTO msg_channels (type, owner_id, owner_name, title, closed, created_by, created_by_role)
      VALUES ('broadcast', NULL, ?, ?, 0, ?, ?)
    `).run(decoded.username || 'Admin', title, decoded.id || null, role || 'admin');
    const ch = usersDb.prepare(`SELECT * FROM msg_channels WHERE id = ?`).get(info.lastInsertRowid);
    return res.status(201).json(ch);
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

app.post('/api/messages/channels/:id/close', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const role = String(decoded.role || '').toLowerCase();
    if (!(role === 'super_admin' || role === 'admin' || role === 'moderator' || decoded.type === 'admin')) {
      return res.status(403).json({ msg: 'Only admins and moderators can close channels' });
    }
    const ch = usersDb.prepare(`SELECT * FROM msg_channels WHERE id = ?`).get(req.params.id);
    if (!ch) return res.status(404).json({ msg: 'Channel not found' });
    if (ch.type !== 'broadcast') {
      return res.status(400).json({ msg: 'Only platform-wide (admin) messages can be closed' });
    }
    usersDb.prepare(`UPDATE msg_channels SET closed = 1 WHERE id = ?`).run(ch.id);
    return res.json({ msg: 'Channel closed', id: ch.id });
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});

app.delete('/api/messages/channels/:id', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const role = String(decoded.role || '').toLowerCase();
    if (!(role === 'super_admin' || role === 'admin' || role === 'moderator' || decoded.type === 'admin')) {
      return res.status(403).json({ msg: 'Only admins and moderators can delete channels' });
    }
    const ch = usersDb.prepare(`SELECT * FROM msg_channels WHERE id = ?`).get(req.params.id);
    if (!ch) return res.status(404).json({ msg: 'Channel not found' });
    if (ch.type !== 'broadcast') {
      return res.status(400).json({ msg: 'Only platform-wide channels can be deleted this way' });
    }
    usersDb.prepare(`DELETE FROM msg_messages WHERE channel_id = ?`).run(ch.id);
    usersDb.prepare(`DELETE FROM msg_channels WHERE id = ?`).run(ch.id);
    return res.json({ msg: 'Channel deleted', id: ch.id });
  } catch (err) {
    return res.status(500).json({ msg: err.message });
  }
});


app.post('/api/messages/channels/:id/read', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const ch = usersDb.prepare(`SELECT * FROM msg_channels WHERE id = ?`).get(req.params.id);
    if (!ch) return res.status(404).json({ msg: 'Channel not found' });
    if (!canAccessChannel(decoded, ch)) return res.status(403).json({ msg: 'Not allowed' });
    const userKey = decoded.id != null
      ? 'u:' + String(decoded.id)
      : 'u:' + String(decoded.username || 'anon');
    const last = usersDb.prepare(
      `SELECT id FROM msg_messages WHERE channel_id = ? ORDER BY id DESC LIMIT 1`
    ).get(ch.id);
    const lastId = (last && last.id) || 0;
    usersDb.prepare(`
      INSERT INTO msg_channel_reads (user_key, channel_id, last_read_id, updated_at)
      VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT(user_key, channel_id) DO UPDATE SET
        last_read_id = excluded.last_read_id,
        updated_at = datetime('now')
    `).run(userKey, ch.id, lastId);
    return res.json({ ok: true, lastReadId: lastId });
  } catch (err) {
    return res.status(401).json({ msg: err.message });
  }
});

app.get('/api/messages/mention-suggestions', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    jwt.verify(token, JWT_SECRET);
    const q = String(req.query.q || '').trim().toLowerCase();
    let rows = usersDb.prepare(`
      SELECT id, name, username, role FROM users
      WHERE lower(role) IN ('student', 'staff')
      ORDER BY name COLLATE NOCASE LIMIT 80
    `).all();
    if (q) {
      rows = rows.filter(r =>
        String(r.name || '').toLowerCase().includes(q) ||
        String(r.username || '').toLowerCase().includes(q)
      );
    }
    return res.json(rows.slice(0, 20).map(r => ({
      id: r.id,
      name: r.name,
      username: r.username,
      role: r.role,
      handle: '@' + String(r.username || r.name || 'user').replace(/\s+/g, '')
    })));
  } catch (err) {
    return res.status(401).json({ msg: err.message });
  }
});

app.get('/api/messages/channels/:id/messages', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const ch = usersDb.prepare(`SELECT * FROM msg_channels WHERE id = ?`).get(req.params.id);
    if (!ch) return res.status(404).json({ msg: 'Channel not found' });
    if (!canAccessChannel(decoded, ch)) return res.status(403).json({ msg: 'Not allowed in this channel' });
    const rows = usersDb.prepare(
      `SELECT id, channel_id, sender_id, sender_name, sender_role, body, attachment_url, attachment_name, attachment_type, created_at, reply_to_id
       FROM msg_messages
       WHERE channel_id = ?
         AND (
           length(trim(COALESCE(body, ''))) > 0
           OR length(trim(COALESCE(attachment_url, ''))) > 0
         )
       ORDER BY id ASC LIMIT 500`
    ).all(ch.id);

    // Attach parent snippet for replies
    const byId = {};
    rows.forEach(r => { byId[r.id] = r; });
    const enriched = rows.map(r => {
      const out = Object.assign({}, r);
      if (r.reply_to_id && byId[r.reply_to_id]) {
        const p = byId[r.reply_to_id];
        out.reply_to = {
          id: p.id,
          sender_name: p.sender_name || '',
          body: String(p.body || '').slice(0, 160),
          attachment_name: p.attachment_name || ''
        };
      } else if (r.reply_to_id) {
        const p = usersDb.prepare(
          `SELECT id, sender_name, body, attachment_name FROM msg_messages WHERE id = ? AND channel_id = ?`
        ).get(r.reply_to_id, ch.id);
        if (p) {
          out.reply_to = {
            id: p.id,
            sender_name: p.sender_name || '',
            body: String(p.body || '').slice(0, 160),
            attachment_name: p.attachment_name || ''
          };
        }
      }
      return out;
    });
    return res.json({ channel: ch, messages: enriched });
  } catch (err) {
    return res.status(401).json({ msg: 'Invalid token' });
  }
});

/** Delete a single message — admin / moderator only */
app.delete('/api/messages/:msgId', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!isAdminLikeRole(decoded)) {
      return res.status(403).json({ msg: 'Only admins and moderators can delete messages' });
    }
    const msgId = parseInt(req.params.msgId, 10);
    if (!msgId) return res.status(400).json({ msg: 'Invalid message' });
    const msg = usersDb.prepare(`SELECT * FROM msg_messages WHERE id = ?`).get(msgId);
    if (!msg) return res.status(404).json({ msg: 'Message not found' });
    usersDb.prepare(`DELETE FROM msg_messages WHERE id = ?`).run(msgId);
    // Clear reply pointers that pointed at this message
    try {
      usersDb.prepare(`UPDATE msg_messages SET reply_to_id = NULL WHERE reply_to_id = ?`).run(msgId);
    } catch (e) {}
    return res.json({ msg: 'Message deleted', id: msgId });
  } catch (err) {
    return res.status(401).json({ msg: 'Invalid token' });
  }
});

/**
 * Pause (mute) a user from sending messages for a duration.
 * Body: { userId?, minutes?, hours?, durationMinutes? } or derive user from messageId
 */
app.post('/api/messages/pause-user', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!isAdminLikeRole(decoded)) {
      return res.status(403).json({ msg: 'Only admins and moderators can pause messaging' });
    }
    const body = req.body || {};
    let userId = body.userId != null ? Number(body.userId) : null;
    if (!userId && body.messageId) {
      const msg = usersDb.prepare(`SELECT sender_id FROM msg_messages WHERE id = ?`).get(Number(body.messageId));
      if (msg && msg.sender_id) userId = Number(msg.sender_id);
    }
    if (!userId) return res.status(400).json({ msg: 'Target user required' });

    let minutes = Number(body.durationMinutes || body.minutes || 0);
    if (body.hours != null) minutes += Number(body.hours) * 60;
    if (!Number.isFinite(minutes) || minutes <= 0) {
      return res.status(400).json({ msg: 'Choose a pause duration (minutes or hours)' });
    }
    minutes = Math.min(minutes, 60 * 24 * 30); // max 30 days
    const until = new Date(Date.now() + minutes * 60 * 1000).toISOString();
    const mutedByName = decoded.username || decoded.name || 'Admin';
    usersDb.prepare(`
      INSERT INTO msg_mutes (user_id, muted_until, reason, muted_by, muted_by_name, created_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(user_id) DO UPDATE SET
        muted_until = excluded.muted_until,
        reason = excluded.reason,
        muted_by = excluded.muted_by,
        muted_by_name = excluded.muted_by_name,
        created_at = datetime('now')
    `).run(userId, until, String(body.reason || 'Paused by moderator').slice(0, 200), decoded.id || null, mutedByName);

    return res.json({
      msg: 'User messaging paused',
      userId,
      mutedUntil: until,
      durationMinutes: minutes
    });
  } catch (err) {
    console.error('pause-user', err);
    return res.status(500).json({ msg: err.message || 'Failed to pause user' });
  }
});

app.delete('/api/messages/pause-user/:userId', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!isAdminLikeRole(decoded)) {
      return res.status(403).json({ msg: 'Only admins and moderators can lift pauses' });
    }
    const userId = parseInt(req.params.userId, 10);
    usersDb.prepare(`DELETE FROM msg_mutes WHERE user_id = ?`).run(userId);
    return res.json({ msg: 'Pause lifted', userId });
  } catch (err) {
    return res.status(401).json({ msg: 'Invalid token' });
  }
});

app.post('/api/messages/channels/:id/messages', upload.single('file'), (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const ch = usersDb.prepare(`SELECT * FROM msg_channels WHERE id = ?`).get(req.params.id);
    if (!ch) return res.status(404).json({ msg: 'Channel not found' });
    if (!canAccessChannel(decoded, ch)) return res.status(403).json({ msg: 'Not allowed in this channel' });
    if (ch.closed) return res.status(400).json({ msg: 'This channel is closed' });

    // Enforce message pause / mute
    if (decoded.id != null && !isAdminLikeRole(decoded)) {
      const mute = getActiveMsgMute(decoded.id);
      if (mute) {
        const untilLocal = new Date(mute.muted_until).toLocaleString();
        return res.status(403).json({
          msg: 'Your messaging is paused until ' + untilLocal + '. Contact an admin if you need help.'
        });
      }
    }

    let body = String((req.body && req.body.body) || '').trim();
    let attachment_url = '';
    let attachment_name = '';
    let attachment_type = '';
    if (req.file) {
      attachment_url = '/uploads/' + req.file.filename;
      attachment_name = req.file.originalname || req.file.filename;
      attachment_type = req.file.mimetype || '';
    }
    if (!body && !attachment_url) {
      return res.status(400).json({ msg: 'Message or file required' });
    }
    if (body.length > 4000) return res.status(400).json({ msg: 'Message too long' });

    let replyToId = null;
    const rawReply = (req.body && req.body.reply_to_id) || '';
    if (rawReply) {
      const rid = parseInt(rawReply, 10);
      if (rid > 0) {
        const parent = usersDb.prepare(
          `SELECT id FROM msg_messages WHERE id = ? AND channel_id = ?`
        ).get(rid, ch.id);
        if (parent) replyToId = parent.id;
      }
    }

    let senderName = decoded.username || 'User';
    try {
      if (decoded.id && decoded.type !== 'admin') {
        const u = usersDb.prepare(`SELECT name, username FROM users WHERE id = ?`).get(decoded.id);
        if (u) senderName = u.name || u.username || senderName;
      }
    } catch (e) {}

    const role = String(decoded.role || '').toLowerCase() || 'student';
    const info = usersDb.prepare(`
      INSERT INTO msg_messages (channel_id, sender_id, sender_name, sender_role, body, attachment_url, attachment_name, attachment_type, reply_to_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(ch.id, decoded.id || null, senderName, role, body, attachment_url, attachment_name, attachment_type, replyToId);
    const msg = usersDb.prepare(`SELECT * FROM msg_messages WHERE id = ?`).get(info.lastInsertRowid);
    if (msg && msg.reply_to_id) {
      const p = usersDb.prepare(
        `SELECT id, sender_name, body, attachment_name FROM msg_messages WHERE id = ?`
      ).get(msg.reply_to_id);
      if (p) {
        msg.reply_to = {
          id: p.id,
          sender_name: p.sender_name || '',
          body: String(p.body || '').slice(0, 160),
          attachment_name: p.attachment_name || ''
        };
      }
    }
    return res.status(201).json(msg);
  } catch (err) {
    console.error('msg post', err);
    return res.status(500).json({ msg: err.message });
  }
});


if (process.env.NOA_SCHEMA_ONLY === '1') {
  console.log('Postgres schema is ready');
  process.exit(0);
}

setInterval(() => { try { pruneExpiredConversations(readAiConv()); } catch (e) {} }, 60 * 60 * 1000);


function forceEndLiveClassByCode(code, reason) {
  code = String(code || '').toUpperCase();
  if (!code) return;
  try {
    io.to(code).emit('class-ended', { reason: reason || 'Class time ended.', code });
    const room = socketRooms.get(code);
    if (room) {
      room.forEach((_, id) => {
        const s = io.sockets.sockets.get(id);
        if (s) {
          try { s.leave(code); } catch (e) {}
          s.data.roomCode = null;
        }
      });
      socketRooms.delete(code);
    }
  } catch (e) {}
  if (liveClasses.has(code)) {
    try { closeClassHistory(code); } catch (e) {}
    liveClasses.delete(code);
    try { deleteLiveClassFromDb(code); } catch (e) {}
  }
}

function expireTimedLiveClasses() {
  const now = Date.now();
  const toEnd = [];
  liveClasses.forEach((room, code) => {
    if (room && room.endsAt) {
      const t = Date.parse(room.endsAt);
      if (Number.isFinite(t) && t <= now) toEnd.push(code);
    }
  });
  toEnd.forEach((code) => forceEndLiveClassByCode(code, 'Class time is up.'));
}
setInterval(expireTimedLiveClasses, 15000);

// ===================== SCHEDULED CLASSES =====================
// A host books classes ahead of time. At the scheduled moment the server opens the class room by itself (same code + port the
// host chose), so it is "fixed" and joinable even before the host arrives. Repeating classes create their next occurrence.
usersDb.exec(`
  CREATE TABLE IF NOT EXISTS scheduled_classes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    series_id TEXT,
    host_id TEXT NOT NULL,
    host_name TEXT DEFAULT '',
    title TEXT DEFAULT '',
    agenda TEXT DEFAULT '',
    start_at TEXT NOT NULL,
    duration_min INTEGER DEFAULT 0,
    tz_offset INTEGER DEFAULT 0,
    repeat TEXT DEFAULT 'none',
    repeat_until TEXT DEFAULT '',
    reminder_min INTEGER DEFAULT 10,
    code TEXT NOT NULL,
    port INTEGER,
    auto_open INTEGER DEFAULT 1,
    settings TEXT DEFAULT '{}',
    status TEXT DEFAULT 'scheduled',
    host_joined INTEGER DEFAULT 0,
    created_at TEXT,
    opened_at TEXT
  )
`);
try { usersDb.exec(`CREATE INDEX IF NOT EXISTS idx_sched_host ON scheduled_classes(host_id)`); } catch (e) {}
try { usersDb.exec(`CREATE INDEX IF NOT EXISTS idx_sched_status ON scheduled_classes(status, start_at)`); } catch (e) {}

const SCHED_REPEATS = ['none', 'daily', 'weekdays', 'weekly', 'monthly'];
const SCHED_REMINDERS = [0, 5, 10, 15, 30, 60, 1440];
const SCHED_MAX_ACTIVE = 100;

function schedClean(v, max) { return String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim().slice(0, max); }
function schedSettings(s) {
  s = s && typeof s === 'object' ? s : {};
  return { board: !!s.board, chat: s.chat !== false, reactions: s.reactions !== false, record: !!s.record };
}
function schedRowToJson(r) {
  let settings = {}; try { settings = JSON.parse(r.settings || '{}'); } catch (e) {}
  const room = liveClasses.get(String(r.code).toUpperCase());
  const liveNow = !!(room && Number(room.scheduledId) === Number(r.id));
  return {
    id: r.id, seriesId: r.series_id, title: r.title, agenda: r.agenda || '', start: r.start_at, durationMin: r.duration_min,
    repeat: r.repeat, repeatUntil: r.repeat_until || '', reminderMin: r.reminder_min, code: r.code, port: r.port,
    autoOpen: !!r.auto_open, settings: schedSettings(settings), status: r.status, hostJoined: !!r.host_joined || !!(room && room.hostJoined),
    liveNow, tzOffset: r.tz_offset, hostName: r.host_name || '', createdAt: r.created_at
  };
}
// Next occurrence, computed in the host's wall-clock (tz_offset = Date#getTimezoneOffset, minutes)
function schedNextStart(iso, repeat, off) {
  const local = new Date(Date.parse(iso) - off * 60000);
  const d = new Date(local.getTime());
  if (repeat === 'daily') d.setUTCDate(d.getUTCDate() + 1);
  else if (repeat === 'weekly') d.setUTCDate(d.getUTCDate() + 7);
  else if (repeat === 'weekdays') { do { d.setUTCDate(d.getUTCDate() + 1); } while (d.getUTCDay() === 0 || d.getUTCDay() === 6); }
  else if (repeat === 'monthly') {
    const day = local.getUTCDate();
    d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + 1);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
  } else return null;
  return new Date(d.getTime() + off * 60000).toISOString();
}
// Make sure a repeating series always has its next upcoming occurrence booked
function schedEnsureNext(r) {
  if (!r || !r.repeat || r.repeat === 'none') return;
  const exists = usersDb.prepare(`SELECT id FROM scheduled_classes WHERE series_id = ? AND status = 'scheduled' AND id != ?`).get(r.series_id, r.id);
  if (exists) return;
  let next = schedNextStart(r.start_at, r.repeat, Number(r.tz_offset) || 0);
  let guard = 0;
  while (next && Date.parse(next) < Date.now() - 60000 && guard++ < 800) next = schedNextStart(next, r.repeat, Number(r.tz_offset) || 0);
  if (!next) return;
  if (r.repeat_until) {
    const untilEnd = Date.parse(r.repeat_until + 'T23:59:59.999Z') - (Number(r.tz_offset) || 0) * 60000;
    if (Number.isFinite(untilEnd) && Date.parse(next) > untilEnd) return;
  }
  usersDb.prepare(`
    INSERT INTO scheduled_classes (series_id, host_id, host_name, title, agenda, start_at, duration_min, tz_offset, repeat, repeat_until, reminder_min, code, port, auto_open, settings, status, host_joined, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', 0, ?)
  `).run(r.series_id, r.host_id, r.host_name, r.title, r.agenda, next, r.duration_min, r.tz_offset, r.repeat, r.repeat_until, r.reminder_min, r.code, r.port, r.auto_open, r.settings, new Date().toISOString());
}
function schedCodeTaken(code, exceptSeries) {
  if (liveClasses.has(code)) return true;
  const row = usersDb.prepare(`SELECT id, series_id FROM scheduled_classes WHERE code = ? AND status IN ('scheduled','open')`).get(code);
  return !!(row && row.series_id !== exceptSeries);
}
// Open the class room for a due schedule (same shape as /api/classes/start)
function schedOpenRoom(r) {
  let code = String(r.code).toUpperCase();
  if (liveClasses.has(code)) {
    const ex = liveClasses.get(code);
    if (ex && Number(ex.scheduledId) === Number(r.id)) return ex;
    do { code = 'NOA-' + Math.random().toString(36).slice(2, 8).toUpperCase(); } while (liveClasses.has(code) || schedCodeTaken(code, null));
    usersDb.prepare(`UPDATE scheduled_classes SET code = ? WHERE id = ?`).run(code, r.id);
    r.code = code;
  }
  let port = normalizeSessionPort(r.port);
  const used = new Set(); liveClasses.forEach((x) => { if (x && x.port != null) used.add(Number(x.port)); });
  if (port == null || used.has(port)) { for (let i = 0; i < 30; i++) { const p = suggestSessionPort(); if (!used.has(p)) { port = p; break; } } }
  const startMs = Date.parse(r.start_at);
  const endsAt = r.duration_min > 0 ? new Date(startMs + r.duration_min * 60000).toISOString() : null;
  let settings = {}; try { settings = JSON.parse(r.settings || '{}'); } catch (e) {}
  const room = {
    host: r.host_name || 'Host', hostId: String(r.host_id), title: r.title || 'Scheduled Class', port,
    createdAt: new Date().toISOString(), endsAt, durationMinutes: r.duration_min || 0, participants: [], banned: [], sharedFile: null,
    scheduledId: r.id, hostJoined: false, settings: schedSettings(settings)
  };
  liveClasses.set(code, room);
  try { saveLiveClassToDb(code, room); } catch (e) {}
  try { upsertClassHistory({ code, port, host: room.host, hostId: room.hostId, title: room.title, createdAt: room.createdAt, endsAt, status: 'live', endedAt: null }); } catch (e) {}
  usersDb.prepare(`UPDATE scheduled_classes SET status = 'open', opened_at = ?, port = ? WHERE id = ?`).run(new Date().toISOString(), port, r.id);
  schedEnsureNext(Object.assign({}, r, { status: 'open' }));
  return room;
}
// Called when the host starts a class from the Start Class popup (optionally linked to a schedule)
function schedLinkOnStart(room, hostId, scheduleId) {
  const r = usersDb.prepare(`SELECT * FROM scheduled_classes WHERE id = ? AND host_id = ?`).get(Number(scheduleId), String(hostId));
  if (!r || (r.status !== 'scheduled' && r.status !== 'open')) return null;
  let parsed = {}; try { parsed = JSON.parse(r.settings || '{}'); } catch (e) {}
  room.scheduledId = r.id; room.hostJoined = true; room.settings = schedSettings(parsed);
  usersDb.prepare(`UPDATE scheduled_classes SET status = 'open', host_joined = 1, opened_at = ? WHERE id = ?`).run(new Date().toISOString(), r.id);
  schedEnsureNext(Object.assign({}, r, { status: 'open' }));
  return room.settings;
}
function schedMarkHostJoined(id) { try { usersDb.prepare(`UPDATE scheduled_classes SET host_joined = 1 WHERE id = ?`).run(Number(id)); } catch (e) {} }

function schedTick() {
  try {
    const now = Date.now(), nowIso = new Date(now).toISOString();
    const due = usersDb.prepare(`SELECT * FROM scheduled_classes WHERE status = 'scheduled' AND start_at <= ? ORDER BY start_at`).all(nowIso);
    due.forEach((r) => {
      const startMs = Date.parse(r.start_at);
      const windowMs = (r.duration_min > 0 ? r.duration_min : 120) * 60000;
      if (now > startMs + windowMs) {                      // the whole slot passed (server was off, or reminder-only class never started)
        usersDb.prepare(`UPDATE scheduled_classes SET status = 'missed' WHERE id = ?`).run(r.id);
        schedEnsureNext(Object.assign({}, r, { status: 'missed' }));
        return;
      }
      if (r.auto_open) schedOpenRoom(r);
    });
    const open = usersDb.prepare(`SELECT * FROM scheduled_classes WHERE status = 'open'`).all();
    open.forEach((r) => {
      const code = String(r.code).toUpperCase(); const room = liveClasses.get(code);
      const mine = room && Number(room.scheduledId) === Number(r.id);
      if (!mine) { usersDb.prepare(`UPDATE scheduled_classes SET status = ? WHERE id = ?`).run(r.host_joined ? 'completed' : 'missed', r.id); return; }
      if (room.hostJoined && !r.host_joined) schedMarkHostJoined(r.id);
      if (!room.hostJoined && now > Date.parse(r.start_at) + 60 * 60000) {   // host never came: close the empty room after an hour
        try { forceEndLiveClassByCode(code, 'The host did not start this class.'); } catch (e) {}
        usersDb.prepare(`UPDATE scheduled_classes SET status = 'missed' WHERE id = ?`).run(r.id);
      }
    });
  } catch (e) { console.error('[schedule] tick failed:', e.message); }
}
setInterval(schedTick, 15000);
setTimeout(schedTick, 3000);

function schedAuth(req, res) { return requireHostAuth(req, res); }
function schedHostId(d) { return d.id != null ? String(d.id) : ''; }

app.get('/api/schedules/mine', (req, res) => {
  const d = schedAuth(req, res); if (!d) return;
  const hid = schedHostId(d);
  const upcoming = usersDb.prepare(`SELECT * FROM scheduled_classes WHERE host_id = ? AND status IN ('scheduled','open') ORDER BY start_at`).all(hid).map((r) => schedRowToJson(r));
  const cutoff = new Date(Date.now() - 60 * 24 * 3600 * 1000).toISOString();
  const past = usersDb.prepare(`SELECT * FROM scheduled_classes WHERE host_id = ? AND status IN ('completed','missed','cancelled') AND start_at >= ? ORDER BY start_at DESC LIMIT 40`).all(hid, cutoff).map((r) => schedRowToJson(r));
  res.json({ serverNow: new Date().toISOString(), upcoming, past });
});

function schedValidate(b, d, existing) {
  const title = schedClean(b.title, 100) || 'Scheduled Class';
  const agenda = schedClean(b.agenda, 1000);
  const startMs = Date.parse(b.start);
  if (!Number.isFinite(startMs)) return { error: 'Choose a valid date and time' };
  if (!existing && startMs < Date.now() - 60000) return { error: 'The start time is in the past' };
  if (startMs > Date.now() + 366 * 24 * 3600 * 1000 * 2) return { error: 'Pick a date within the next two years' };
  let duration = parseInt(b.durationMin, 10); if (!Number.isFinite(duration) || duration < 0) duration = 0; if (duration > 720) duration = 720;
  const repeat = SCHED_REPEATS.includes(b.repeat) ? b.repeat : 'none';
  let until = '';
  if (repeat !== 'none' && b.repeatUntil) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.repeatUntil))) return { error: 'Invalid "repeat until" date' };
    until = String(b.repeatUntil);
  }
  let reminder = parseInt(b.reminderMin, 10); if (!SCHED_REMINDERS.includes(reminder)) reminder = 10;
  let code = String(b.code || '').trim().toUpperCase();
  if (code && !/^[A-Z0-9_-]{3,24}$/.test(code)) return { error: 'Class code: 3-24 letters, numbers, - or _' };
  if (!code) code = existing ? existing.code : null;
  const port = normalizeSessionPort(b.port);
  if (b.port != null && String(b.port).trim() !== '' && port == null) return { error: 'Class port must be a number between 1 and 65535' };
  let tz = parseInt(b.tzOffset, 10); if (!Number.isFinite(tz) || Math.abs(tz) > 14 * 60) tz = 0;
  return { title, agenda, startIso: new Date(startMs).toISOString(), duration, repeat, until, reminder, code, port, tz, autoOpen: b.autoOpen === false ? 0 : 1, settings: schedSettings(b.settings) };
}

app.post('/api/schedules', (req, res) => {
  const d = schedAuth(req, res); if (!d) return;
  const hid = schedHostId(d);
  const v = schedValidate(req.body || {}, d, null);
  if (v.error) return res.status(400).json({ msg: v.error });
  const active = usersDb.prepare(`SELECT COUNT(*) AS c FROM scheduled_classes WHERE host_id = ? AND status IN ('scheduled','open')`).get(hid);
  if (active && Number(active.c) >= SCHED_MAX_ACTIVE) return res.status(400).json({ msg: 'You have reached the limit of ' + SCHED_MAX_ACTIVE + ' scheduled classes' });
  let code = v.code;
  if (code && schedCodeTaken(code, null)) return res.status(409).json({ msg: 'That class code is already used by another class. Choose a different one.' });
  if (!code) { do { code = 'NOA-' + Math.random().toString(36).slice(2, 8).toUpperCase(); } while (schedCodeTaken(code, null)); }
  let port = v.port; if (port == null) port = suggestSessionPort();
  const series = 'S' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const info = usersDb.prepare(`
    INSERT INTO scheduled_classes (series_id, host_id, host_name, title, agenda, start_at, duration_min, tz_offset, repeat, repeat_until, reminder_min, code, port, auto_open, settings, status, host_joined, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', 0, ?)
  `).run(series, hid, d.name || d.username || 'Host', v.title, v.agenda, v.startIso, v.duration, v.tz, v.repeat, v.until, v.reminder, code, port, v.autoOpen, JSON.stringify(v.settings), new Date().toISOString());
  const row = usersDb.prepare(`SELECT * FROM scheduled_classes WHERE id = ?`).get(info.lastInsertRowid);
  res.status(201).json({ msg: 'Class scheduled', schedule: schedRowToJson(row) });
});

function schedOwn(req, res) {
  const d = schedAuth(req, res); if (!d) return null;
  const r = usersDb.prepare(`SELECT * FROM scheduled_classes WHERE id = ? AND host_id = ?`).get(Number(req.params.id), schedHostId(d));
  if (!r) { res.status(404).json({ msg: 'Scheduled class not found' }); return null; }
  return { d, r };
}

app.put('/api/schedules/:id', (req, res) => {
  const o = schedOwn(req, res); if (!o) return;
  const { d, r } = o;
  if (r.status !== 'scheduled') return res.status(409).json({ msg: 'This class has already started or finished, so it can no longer be edited.' });
  const v = schedValidate(req.body || {}, d, r);
  if (v.error) return res.status(400).json({ msg: v.error });
  if (v.code && v.code !== r.code && schedCodeTaken(v.code, r.series_id)) return res.status(409).json({ msg: 'That class code is already used by another class.' });
  usersDb.prepare(`
    UPDATE scheduled_classes SET title = ?, agenda = ?, start_at = ?, duration_min = ?, tz_offset = ?, repeat = ?, repeat_until = ?, reminder_min = ?,
      code = ?, port = ?, auto_open = ?, settings = ? WHERE id = ?
  `).run(v.title, v.agenda, v.startIso, v.duration, v.tz, v.repeat, v.until, v.reminder, v.code || r.code, v.port != null ? v.port : r.port, v.autoOpen, JSON.stringify(v.settings), r.id);
  // keep the rest of the series consistent (same code/port, title, settings) for upcoming occurrences
  usersDb.prepare(`UPDATE scheduled_classes SET title = ?, agenda = ?, duration_min = ?, repeat = ?, repeat_until = ?, reminder_min = ?, code = ?, port = ?, auto_open = ?, settings = ?
    WHERE series_id = ? AND status = 'scheduled' AND id != ?`)
    .run(v.title, v.agenda, v.duration, v.repeat, v.until, v.reminder, v.code || r.code, v.port != null ? v.port : r.port, v.autoOpen, JSON.stringify(v.settings), r.series_id, r.id);
  const row = usersDb.prepare(`SELECT * FROM scheduled_classes WHERE id = ?`).get(r.id);
  schedEnsureNext(row);
  res.json({ msg: 'Schedule updated', schedule: schedRowToJson(row) });
});

app.delete('/api/schedules/:id', (req, res) => {
  const o = schedOwn(req, res); if (!o) return;
  const { r } = o;
  const wholeSeries = String((req.query && req.query.series) || '') === '1';
  const code = String(r.code).toUpperCase(); const room = liveClasses.get(code);
  if (r.status === 'open' && room && Number(room.scheduledId) === Number(r.id) && !room.hostJoined) {
    try { forceEndLiveClassByCode(code, 'This scheduled class was cancelled by the host.'); } catch (e) {}
  }
  if (wholeSeries) usersDb.prepare(`DELETE FROM scheduled_classes WHERE series_id = ? AND host_id = ? AND status IN ('scheduled','cancelled','missed') `).run(r.series_id, r.host_id);
  usersDb.prepare(`DELETE FROM scheduled_classes WHERE id = ? AND host_id = ? AND NOT (status = 'open' AND host_joined = 1)`).run(r.id, r.host_id);
  res.json({ msg: wholeSeries ? 'The whole series was deleted' : 'Scheduled class deleted' });
});

app.post('/api/schedules/:id/skip', (req, res) => {
  const o = schedOwn(req, res); if (!o) return;
  const { r } = o;
  if (r.status !== 'scheduled') return res.status(409).json({ msg: 'Only an upcoming class can be skipped' });
  usersDb.prepare(`UPDATE scheduled_classes SET status = 'cancelled' WHERE id = ?`).run(r.id);
  if (r.repeat !== 'none') schedEnsureNext(Object.assign({}, r, { status: 'cancelled' }));
  res.json({ msg: r.repeat !== 'none' ? 'Skipped. The next one in the series is still booked.' : 'Cancelled' });
});

// Students (and other staff): upcoming classes from the staff they study with. The code and port appear 15 minutes before the start.
app.get('/api/schedules/upcoming', (req, res) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ msg: 'Login required' });
  let d; try { d = jwt.verify(token, JWT_SECRET); } catch (e) { return res.status(401).json({ msg: 'Invalid or expired token' }); }
  const me = Number(d.id);
  let hostIds = [];
  try {
    const owner = usersDb.prepare(`SELECT owner_staff_id FROM users WHERE id = ?`).get(me);
    const follows = usersDb.prepare(`SELECT staff_id FROM staff_follows WHERE student_id = ?`).all(me).map((x) => Number(x.staff_id));
    const base = [...new Set([owner && Number(owner.owner_staff_id), ...follows].filter(Boolean))];
    let co = [];
    if (base.length) { try { co = usersDb.prepare(`SELECT id FROM users WHERE parent_staff_id IN (${base.map(() => '?').join(',')})`).all(...base).map((x) => Number(x.id)); } catch (e) {} }
    hostIds = [...new Set([...base, ...co])].map(String);
  } catch (e) {}
  if (!hostIds.length) return res.json({ upcoming: [] });
  const rows = usersDb.prepare(`SELECT * FROM scheduled_classes WHERE host_id IN (${hostIds.map(() => '?').join(',')}) AND status IN ('scheduled','open') ORDER BY start_at LIMIT 12`).all(...hostIds);
  const now = Date.now();
  res.json({ serverNow: new Date(now).toISOString(), upcoming: rows.map((r) => {
    const reveal = r.status === 'open' || Date.parse(r.start_at) - now <= 15 * 60000;
    return { id: r.id, title: r.title, agenda: r.agenda || '', start: r.start_at, durationMin: r.duration_min, hostName: r.host_name || '', live: r.status === 'open', code: reveal ? r.code : null, port: reveal ? r.port : null };
  }) });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log(`Socket.IO signaling ready for WebRTC classes`);
  console.log(`Frontend: http://localhost:${PORT}/index.html`);
  console.log(`Dashboard: http://localhost:${PORT}/dashboard.html`);
  console.log(`Admin (env super_admin only): http://localhost:${PORT}/admin.html`);
});