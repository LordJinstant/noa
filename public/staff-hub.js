'use strict';
/**
 * staff-hub.js — Co-staff team.
 *
 *   A staff member can add Co-staff under them. They get full control over their co-staff (and over their co-staff's
 *   students) and nothing else. A co-staff is a staff account that is limited to class activities: they cannot add
 *   students, cannot add staff/co-staff, and cannot manage anyone.
 *
 * Installed from server.js:  require('./staff-hub')({ app, usersDb, jwt, JWT_SECRET, bcrypt, resolveStaffDbId, isAdminLikeRole });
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
