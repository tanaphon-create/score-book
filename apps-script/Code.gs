/**
 * สมุดคะแนนรายห้อง — ฐานข้อมูล Google Sheet
 * วิธีติดตั้ง: ดู README.md ในโฟลเดอร์ score-book
 *
 * 1) ใส่อีเมลครูที่มีสิทธิ์ใน TEACHER_EMAILS (หน้าเว็บล็อกอิน Google แล้วส่ง token มาให้ตรวจ)
 * 2) Deploy > New deployment > Web app
 *    Execute as: Me   ·   Who has access: Anyone
 */
const TEACHER_EMAILS = ['tanaphon@wangchan.ac.th'];
const FIREBASE_API_KEY = 'AIzaSyAtzOh4utxj9-ry2PNWH7YrqMb_UjuaNOs'; // โปรเจกต์ quizlive-wcw (ใช้ตรวจ token เท่านั้น)

// ตรวจ Firebase ID token กับ Google: ต้องเป็นอีเมลครูที่ยืนยันแล้ว (จำผลไว้ 30 นาที ไม่ต้องถามซ้ำทุกครั้ง)
function authOk_(p) {
  const tok = String(p.idToken || '');
  if (tok.length < 100) return false;
  const cache = CacheService.getScriptCache();
  const key = 'tk_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, tok));
  const hit = cache.get(key);
  if (hit) return hit === '1';
  const r = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify({idToken: tok}), muteHttpExceptions: true
  });
  let ok = false;
  if (r.getResponseCode() === 200) {
    const u = (JSON.parse(r.getContentText()).users || [])[0];
    ok = !!u && u.emailVerified === true && TEACHER_EMAILS.indexOf(String(u.email || '').toLowerCase()) >= 0;
  }
  cache.put(key, ok ? '1' : '0', ok ? 1800 : 60);
  return ok;
}

// ถ้าสคริปต์ไม่ได้สร้างจากเมนู ส่วนขยาย > Apps Script ของชีตโดยตรง ให้ใส่รหัสไฟล์ชีตที่นี่ (ส่วนที่อยู่ระหว่าง /d/ กับ /edit ในลิงก์)
const SPREADSHEET_ID = '';
function ss_() { return SPREADSHEET_ID ? SpreadsheetApp.openById(SPREADSHEET_ID) : SpreadsheetApp.getActiveSpreadsheet(); }

const DATA_SHEET = '_data';      // ชีตเก็บข้อมูลดิบ (ซ่อนไว้) — อย่าแก้ไขด้วยมือ
const CHUNK = 45000;             // 1 เซลล์เก็บได้ไม่เกิน 50,000 ตัวอักษร
const ATT = {P: 'มา', S: 'สาย', A: 'ขาด', L: 'ลากิจ', H: 'ลาป่วย', E: 'กิจกรรม'};

function doGet() {
  return out_({ok: true, app: 'scorebook', hint: 'ใช้ POST จากหน้าเว็บสมุดคะแนน'});
}

function doPost(e) {
  let p = {};
  try { p = JSON.parse(e.postData.contents); } catch (_) {}
  try {
    // หน้านักเรียน: ค้นด้วยเลขประจำตัว ไม่ต้องล็อกอิน (ส่งเฉพาะข้อมูลของคนนั้น และเฉพาะเมื่อครูเปิดไว้)
    if (p.action === 'student') return out_(studentLookup_(p.code));
    if (!authOk_(p)) return out_({ok: false, error: 'auth'});
    if (p.action === 'ping') return out_({ok: true, publish: isPublished_()});
    if (p.action === 'setpublish') {
      PropertiesService.getScriptProperties().setProperty('PUBLISH', p.on ? '1' : '0');
      return out_({ok: true, publish: isPublished_()});
    }
    if (p.action === 'load') return out_(Object.assign({ok: true}, load_()));
    if (p.action === 'save') {
      // หน้าเว็บรุ่นเก่าไม่มีระบบกันเขียนทับ — ไม่รับ ให้รีเฟรชหน้าเว็บก่อน (กันเครื่องที่ถือข้อมูลเก่าส่งทับของใหม่)
      if (!p.guard) return out_({ok: false, error: 'update'});
      const lock = LockService.getScriptLock();
      lock.waitLock(25000);
      let res;
      try { res = save_(p); } finally { lock.releaseLock(); }
      return out_(Object.assign({ok: true, at: Date.now()}, res));
    }
    if (p.action === 'classes') return out_(classesBrief_());
    if (p.action === 'addbonus') {
      const lock = LockService.getScriptLock();
      lock.waitLock(25000);
      try { return out_(addBonus_(p)); } finally { lock.releaseLock(); }
    }
    if (p.action === 'setexam') {
      const lock = LockService.getScriptLock();
      lock.waitLock(25000);
      try { return out_(setExam_(p)); } finally { lock.releaseLock(); }
    }
    return out_({ok: false, error: 'action'});
  } catch (err) {
    return out_({ok: false, error: String(err && err.message || err)});
  }
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

/* ---------------- หน้านักเรียนดูคะแนน (สาธารณะ) ---------------- */
function isPublished_() { return PropertiesService.getScriptProperties().getProperty('PUBLISH') === '1'; }

function studentLookup_(code) {
  if (!isPublished_()) return {ok: false, error: 'closed'};
  code = String(code == null ? '' : code).trim();
  if (!code || code.length > 30) return {ok: false, error: 'code'};
  // กันการไล่เดาเลข: จำกัดจำนวนครั้งต่อนาทีของทั้งระบบ
  const cache = CacheService.getScriptCache();
  const n = Number(cache.get('lk') || 0);
  if (n >= 90) return {ok: false, error: 'busy'};
  cache.put('lk', String(n + 1), 60);

  const found = [];
  load_().classes.forEach(c => {
    const st = (c.students || []).find(x => String(x.code).trim() === code);
    if (!st) return;
    const sc = {};
    (c.tasks || []).forEach(t => { const v = c.scores && c.scores[t.id] && c.scores[t.id][st.id]; sc[t.id] = (v === undefined || v === '') ? null : v; });
    const att = [];
    Object.keys(c.attendance || {}).sort().forEach(d => { const v = c.attendance[d][st.id]; if (v) att.push({d: d, v: v}); });
    found.push({
      cls: c.name, subject: c.subject || '',
      student: {no: st.no, code: st.code, name: st.name},
      tasks: (c.tasks || []).map(t => ({name: t.name, max: t.max, cat: t.cat, score: sc[t.id]})),
      bonus: (c.bonus || []).filter(b => b.sid === st.id).map(b => ({pts: b.pts, reason: b.reason, date: b.date})),
      attendance: att
    });
  });
  return found.length ? {ok: true, results: found} : {ok: false, error: 'notfound'};
}

/* ---------------- raw storage ---------------- */
// คอลัมน์: A id · B อัปเดตล่าสุด · C ชื่อชีตที่สร้าง (JSON) · D… ข้อมูล JSON แบ่งเป็นช่วง
function dataSheet_() {
  const ss = ss_();
  let sh = ss.getSheetByName(DATA_SHEET);
  if (!sh) {
    sh = ss.insertSheet(DATA_SHEET);
    sh.getRange(1, 1, 1, 4).setValues([['id', 'updated', 'sheets', 'json…']]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.hideSheet();
  }
  return sh;
}

function readRows_() {
  const sh = dataSheet_();
  const last = sh.getLastRow();
  if (last < 2) return [];
  const w = Math.max(4, sh.getLastColumn());
  return sh.getRange(2, 1, last - 1, w).getValues().map((r, i) => ({
    row: i + 2,
    id: String(r[0]),
    sheets: r[2] ? JSON.parse(r[2]) : [],
    json: r.slice(3).join('')
  })).filter(r => r.id);
}

// ลายนิ้วมือของข้อมูลแต่ละห้อง — หน้าเว็บส่งค่านี้กลับมาตอนบันทึก ถ้าไม่ตรง = มีเครื่องอื่นแก้ไปก่อนแล้ว
function rev_(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36) + '.' + s.length;
}

function load_() {
  const classes = [], revs = {};
  let meta = null;
  readRows_().forEach(r => {
    if (!r.json) return;
    const v = JSON.parse(r.json);
    if (r.id === '__meta') meta = v; else { classes.push(v); revs[r.id] = rev_(r.json); }
  });
  return {classes: classes, meta: meta, revs: revs};
}

function writeRow_(rows, id, json, sheets) {
  const sh = dataSheet_();
  const parts = [];
  for (let i = 0; i < json.length; i += CHUNK) parts.push(json.slice(i, i + CHUNK));
  const vals = [id, new Date(), JSON.stringify(sheets || [])].concat(parts);
  let r = rows.find(x => x.id === id);
  let rowNo = r ? r.row : sh.getLastRow() + 1;
  if (r) {
    const w = sh.getLastColumn();
    if (w > 0) sh.getRange(rowNo, 1, 1, w).clearContent();
  }
  sh.getRange(rowNo, 1, 1, vals.length).setNumberFormat('@').setValues([vals]);
  sh.getRange(rowNo, 2).setNumberFormat('yyyy-mm-dd hh:mm');
  if (!r) rows.push({row: rowNo, id: id, sheets: sheets || []});
}

// p.guard: บันทึกจากหน้าเว็บ — เขียนเฉพาะห้องที่ข้อมูลบน Sheet ยังเป็นรุ่นเดียวกับที่เครื่องนั้นโหลดไป (p.base[id])
// ห้องที่ถูกแก้จากที่อื่นไปก่อน จะไม่เขียน แต่ส่งข้อมูลล่าสุดกลับไป (conflicts) ให้หน้าเว็บรวมแล้วส่งใหม่
function save_(p) {
  const ss = ss_();
  const rows = readRows_();
  const guard = !!p.guard, base = p.base || {}, delBase = p.delBase || {};
  const saved = {}, conflicts = [], revs = {};
  const dirty = dirty_();

  (p.classes || []).forEach(c => {
    if (!c || !c.id) return;
    const old = rows.find(x => x.id === c.id);
    if (guard && old && old.json && rev_(old.json) !== base[c.id]) {
      conflicts.push(JSON.parse(old.json)); revs[c.id] = rev_(old.json); return;
    }
    const js = JSON.stringify(c);
    writeRow_(rows, c.id, js, old ? old.sheets : []);
    saved[c.id] = rev_(js);
    dirty[c.id] = Date.now();
  });
  PropertiesService.getScriptProperties().setProperty('DIRTY', JSON.stringify(dirty));

  if (p.meta) writeRow_(rows, '__meta', JSON.stringify(p.meta), []);

  const sh = dataSheet_();
  (p.deleted || []).forEach(id => {
    const fresh = readRows_();
    const r = fresh.find(x => x.id === id);
    if (!r) return;
    if (guard && r.json && rev_(r.json) !== delBase[id]) {
      conflicts.push(JSON.parse(r.json)); revs[id] = rev_(r.json); return;
    }
    r.sheets.forEach(n => { const s = ss.getSheetByName(n); if (s) ss.deleteSheet(s); });
    sh.deleteRow(r.row);
  });
  // ยังไม่ได้ตั้งตัวอัปเดตอัตโนมัติ (setupAutoRefresh) → อัปเดตแท็บอ่านง่ายทันทีแบบเดิม
  if (PropertiesService.getScriptProperties().getProperty('AUTO') !== '1') refreshDirty_();
  return {saved: saved, conflicts: conflicts, revs: revs};
}

/* ---------------- อัปเดตแท็บอ่านง่าย (แยกจากการบันทึก ให้หน้าเว็บบันทึกได้เร็ว) ---------------- */
function dirty_() {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty('DIRTY') || '{}'); } catch (_) { return {}; }
}
function refreshDirty_() {
  const props = PropertiesService.getScriptProperties();
  const dirty = dirty_(), ids = Object.keys(dirty);
  if (!ids.length) return 0;
  const ss = ss_(), sh = dataSheet_();
  let n = 0;
  ids.forEach(id => {
    const r = readRows_().find(x => x.id === id);
    if (r && r.json) {
      const names = writeReadable_(ss, JSON.parse(r.json));
      r.sheets.filter(x => names.indexOf(x) < 0).forEach(x => { const o = ss.getSheetByName(x); if (o) ss.deleteSheet(o); });
      sh.getRange(r.row, 3).setNumberFormat('@').setValue(JSON.stringify(names));
      n++;
    }
    delete dirty[id];
  });
  props.setProperty('DIRTY', JSON.stringify(dirty));
  return n;
}
// ตัวตั้งเวลา: ทุก 5 นาที อัปเดตแท็บอ่านง่ายของห้องที่มีการแก้ (ไม่มีการแก้ = จบทันที)
function autoRefresh() {
  if (!Object.keys(dirty_()).length) return;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;   // กำลังบันทึกอยู่ — รอรอบถัดไป
  try { refreshDirty_(); } finally { lock.releaseLock(); }
}
// ▶ กดเรียกใช้ครั้งเดียว: ตั้งเวลาอัปเดตแท็บอ่านง่ายทุก 5 นาที → การบันทึกจากหน้าเว็บจะเร็วขึ้นมาก
function setupAutoRefresh() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'autoRefresh').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('autoRefresh').timeBased().everyMinutes(5).create();
  PropertiesService.getScriptProperties().setProperty('AUTO', '1');
  autoRefresh();
  Logger.log('ตั้งเวลาเรียบร้อย — แท็บคะแนน/เช็คชื่อ/คะแนนเสริมจะอัปเดตภายใน 5 นาทีหลังแก้จากหน้าเว็บ');
}
// ▶ อยากเห็นแท็บอ่านง่ายล่าสุดทันที: กดเรียกใช้ฟังก์ชันนี้
function refreshNow() {
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try { Logger.log('อัปเดตแล้ว ' + refreshDirty_() + ' ห้อง'); } finally { lock.releaseLock(); }
}
// ▶ ยกเลิกการตั้งเวลา (กลับไปอัปเดตทันทีทุกครั้งแบบเดิม)
function removeAutoRefresh() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'autoRefresh').forEach(t => ScriptApp.deleteTrigger(t));
  PropertiesService.getScriptProperties().deleteProperty('AUTO');
  refreshNow();
}

/* ---------------- readable tabs ---------------- */
function safeName_(s) { return String(s).replace(/[\[\]\*\?\/\\:]/g, '-').slice(0, 80); }

function grade_(p) {
  if (p >= 80) return 4; if (p >= 75) return 3.5; if (p >= 70) return 3; if (p >= 65) return 2.5;
  if (p >= 60) return 2; if (p >= 55) return 1.5; if (p >= 50) return 1; return 0;
}

function sheetFor_(ss, name, sig) {
  const props = PropertiesService.getScriptProperties(), key = 'fmt:' + name;
  let sh = ss.getSheetByName(name);
  const fresh = !sh;
  if (fresh) sh = ss.insertSheet(name);
  sig = rev_(sig);
  const fmt = fresh || props.getProperty(key) !== sig;
  if (fmt) { sh.clear(); props.setProperty(key, sig); } else sh.clearContents();
  return {sh: sh, fmt: fmt};
}

function writeReadable_(ss, c) {
  const base = safeName_(c.name || 'ห้อง');
  const scoreName = base + ' คะแนน';
  const attName = base + ' เช็คชื่อ';
  const students = (c.students || []).slice().sort((a, b) => ((+a.no || 9999) - (+b.no || 9999)));
  const tasks = c.tasks || [];
  const dates = Object.keys(c.attendance || {}).sort();
  const max = tasks.reduce((a, t) => a + (+t.max || 0), 0);

  // --- คะแนน ---
  const head = ['เลขที่', 'รหัส', 'ชื่อ-สกุล'].concat(tasks.map(t => t.name + ' (' + t.max + ')'),
    ['คะแนนเสริม', 'รวม (' + max + ')', 'ร้อยละ', 'เกรด', 'มาเรียน %', 'ขาด', 'ลากิจ', 'ลาป่วย', 'สาย', 'กิจกรรม']);
  const body = students.map(s => {
    let raw = 0;
    const cells = tasks.map(t => {
      const v = c.scores && c.scores[t.id] ? c.scores[t.id][s.id] : null;
      if (v != null && v !== '') { raw += +v; return +v; }
      return '';
    });
    const bonus = (c.bonus || []).filter(b => b.sid === s.id).reduce((a, b) => a + (+b.pts || 0), 0);
    const total = raw + bonus;
    const pct = max ? Math.min(100, total / max * 100) : 0;
    const att = {P: 0, A: 0, L: 0, S: 0, H: 0, E: 0, n: 0};
    dates.forEach(d => { const x = c.attendance[d][s.id]; if (x && att[x] != null) { att[x]++; att.n++; } });
    const attPct = att.n ? (att.P + att.S + att.E) / att.n * 100 : '';
    const ms = attPct !== '' && attPct < 80;
    return [s.no, s.code, s.name].concat(cells,
      [bonus || '', Math.round(total * 100) / 100, Math.round(pct * 100) / 100, ms ? 'มส' : (max ? grade_(pct) : ''),
       attPct === '' ? '' : Math.round(attPct * 10) / 10, att.A, att.L, att.H, att.S, att.E]);
  });
  const S1 = sheetFor_(ss, scoreName, 'v2|' + head.join('|') + '|' + body.length), sh = S1.sh;
  const all1 = [[(c.name || '') + (c.subject ? ' · ' + c.subject : '') + '   (อัปเดตจากเว็บ ' +
    Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'd/M/yyyy HH:mm') + ' — แก้ไขคะแนนผ่านหน้าเว็บเท่านั้น)'].concat(Array(head.length - 1).fill(''))]
    .concat([head], body);
  sh.getRange(1, 1, all1.length, head.length).setValues(all1);
  if (S1.fmt) {
    sh.getRange(1, 1).setFontWeight('bold');
    sh.getRange(2, 1, 1, head.length).setFontWeight('bold').setBackground('#eef0ff').setWrap(true);
    sh.setFrozenRows(2); sh.setFrozenColumns(3);
    sh.setColumnWidth(3, 220);
  }

  // --- เช็คชื่อ ---
  const ah = ['เลขที่', 'ชื่อ-สกุล'].concat(dates, ['มา', 'สาย', 'กิจกรรม', 'ขาด', 'ลากิจ', 'ลาป่วย', 'มาเรียน %']);
  const ab = students.map(s => {
    const n = {P: 0, A: 0, L: 0, S: 0, H: 0, E: 0};
    const cells = dates.map(d => { const x = c.attendance[d][s.id]; if (x && n[x] != null) n[x]++; return x ? (ATT[x] || x) : ''; });
    const all = n.P + n.A + n.L + n.S + n.H + n.E;
    return [s.no, s.name].concat(cells, [n.P, n.S, n.E, n.A, n.L, n.H, all ? Math.round((n.P + n.S + n.E) / all * 1000) / 10 : '']);
  });
  const S2 = sheetFor_(ss, attName, 'v2|' + ah.join('|') + '|' + ab.length), sa = S2.sh;
  if (S2.fmt) sa.getRange(1, 1, 1, ah.length).setNumberFormat('@');
  sa.getRange(1, 1, ab.length + 1, ah.length).setValues([ah].concat(ab));
  if (S2.fmt) {
    sa.getRange(1, 1, 1, ah.length).setFontWeight('bold').setBackground('#eef0ff');
    sa.setFrozenRows(1); sa.setFrozenColumns(2);
    sa.setColumnWidth(2, 220);
  }
  if (S2.fmt && ab.length && dates.length) {
    const rng = sa.getRange(2, 3, ab.length, dates.length);
    sa.setConditionalFormatRules([
      SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('ขาด').setBackground('#fdecec').setFontColor('#dc2626').setRanges([rng]).build(),
      SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('ลากิจ').setBackground('#e4f3fb').setFontColor('#0284c7').setRanges([rng]).build(),
      SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('ลาป่วย').setBackground('#fae8ff').setFontColor('#a21caf').setRanges([rng]).build(),
      SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('กิจกรรม').setBackground('#dcf5f1').setFontColor('#0f766e').setRanges([rng]).build(),
      SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('สาย').setBackground('#fdf3e2').setFontColor('#d97706').setRanges([rng]).build()
    ]);
  }
  if (S1.fmt) band_(sh, 2, body.length, head.length);
  if (S2.fmt) band_(sa, 1, ab.length, ah.length);

  // --- คะแนนเสริม ---
  const bonusName = base + ' คะแนนเสริม';
  const byId = {}; students.forEach(s => byId[s.id] = s);
  const log = (c.bonus || []).filter(b => byId[b.sid]).sort((a, b) => a.ts - b.ts);
  const bh = ['วันที่', 'เลขที่', 'ชื่อ-สกุล', 'คะแนน', 'เหตุผล'];
  const bb = log.map(b => [b.date, byId[b.sid].no, byId[b.sid].name, +b.pts, b.reason || '']);
  const S3 = sheetFor_(ss, bonusName, 'v2|' + bb.length), sb = S3.sh;
  if (S3.fmt && bb.length) sb.getRange(2, 1, bb.length, 1).setNumberFormat('@');
  const all3 = [bh].concat(bb);
  if (bb.length) all3.push(['', '', 'รวมทั้งหมด', '=SUM(D2:D' + (bb.length + 1) + ')', '']);
  sb.getRange(1, 1, all3.length, bh.length).setValues(all3);
  if (S3.fmt) {
    sb.getRange(1, 1, 1, bh.length).setFontWeight('bold').setBackground('#eef0ff');
    if (bb.length) sb.getRange(bb.length + 2, 3, 1, 2).setFontWeight('bold');
    sb.setFrozenRows(1); sb.setColumnWidth(3, 220); sb.setColumnWidth(5, 260);
    band_(sb, 1, bb.length, bh.length);
  }

  return [scoreName, attName, bonusName];
}

// สลับสีแถวให้อ่านง่าย + จัดกึ่งกลาง
function band_(sh, headRow, n, w) {
  sh.getBandings().forEach(b => b.remove());
  if (n > 0) {
    sh.getRange(headRow, 1, n + 1, w).applyRowBanding(SpreadsheetApp.BandingTheme.INDIGO, true, false);
    sh.getRange(headRow, 1, n + 1, w).setHorizontalAlignment('center').setVerticalAlignment('middle');
  }
  sh.getRange(headRow, 1, 1, w).setFontColor('#ffffff').setBackground('#4f46e5').setFontWeight('bold');
}


// กดเรียกใช้ครั้งเดียวเพื่อให้สิทธิ์ "เชื่อมต่อบริการภายนอก" (ใช้ตรวจการล็อกอินครูกับ Google)
function setupLoginCheck() {
  const r = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY, {method: 'post', contentType: 'application/json', payload: '{"idToken":"x"}', muteHttpExceptions: true});
  Logger.log('ตรวจการล็อกอินพร้อมใช้งาน (HTTP ' + r.getResponseCode() + ')');
}


/* ---------------- รับคะแนนพิเศษจากเกมคำถามฟลุ๊กถูก ---------------- */
// รายชื่อห้อง + เลขประจำตัวนักเรียน (ใช้จับคู่ในหน้าเกม ไม่ส่งคะแนนออกไป)
function classesBrief_() {
  return {ok: true, classes: load_().classes.map(c => ({
    id: c.id, name: c.name, subject: c.subject || '',
    students: (c.students || []).map(s => ({code: String(s.code || '').trim(), name: s.name})),
    sets: setsBrief_(c)
  }))};
}
// ชุดกลุ่มของห้อง (ใช้ในโหมดห้องเรียน) — สมาชิกส่งเป็นเลขประจำตัว
function setsBrief_(c) {
  const sets = (c.gsets && c.gsets.length) ? c.gsets : ((c.groups && c.groups.length) ? [{id: 'legacy', name: 'ชุดกลุ่ม 1', groups: c.groups}] : []);
  const codeOf = {};
  (c.students || []).forEach(s => { codeOf[s.id] = String(s.code || '').trim(); });
  return sets.map(gs => ({id: gs.id, name: gs.name, groups: (gs.groups || []).map(g => ({name: g.name, members: (g.members || []).map(id => codeOf[id]).filter(Boolean)}))}));
}

// คะแนนสอบนอกตาราง → ช่องคะแนน 1 ช่องต่อชุดสอบ (ext = รหัสห้องสอบ) — บันทึกซ้ำจะอัปเดตช่องเดิม
function setExam_(p) {
  const all = load_();
  const c = all.classes.find(x => x.id === p.classId);
  if (!c) return {ok: false, error: 'class'};
  c.tasks = c.tasks || []; c.scores = c.scores || {};
  const ext = String(p.ext || '').slice(0, 60);
  if (!ext) return {ok: false, error: 'ext'};
  const max = Math.max(1, Math.min(1000, Number(p.max) || 1));
  const name = String(p.name || 'สอบนอกตาราง').slice(0, 80);
  const cat = ['work', 'ex', 'quiz', 'mid', 'final', 'att'].indexOf(p.cat) >= 0 ? p.cat : 'quiz';
  let t = c.tasks.find(x => x.ext === ext);
  if (!t) { t = {id: 'ex' + Math.random().toString(36).slice(2, 9), name: name, max: max, cat: cat, ext: ext}; c.tasks.push(t); }
  else { t.name = name; t.max = max; t.cat = cat; }
  t.extAt = Date.now();
  const sc = c.scores[t.id] = c.scores[t.id] || {};
  const set = [], missing = [];
  (p.entries || []).slice(0, 200).forEach(e => {
    const code = String(e.code || '').trim();
    const st = (c.students || []).find(s => String(s.code || '').trim() === code);
    if (!code || !st) { missing.push(code); return; }
    sc[st.id] = Math.max(0, Math.min(max, Number(e.score) || 0));
    set.push({code: code, name: st.name, score: sc[st.id]});
  });
  save_({classes: [c]});
  return {ok: true, cls: c.name, task: t.name, set: set, missing: missing};
}

// เพิ่มคะแนนเสริมลงห้องที่เลือก จับคู่ด้วยเลขประจำตัว — กดซ้ำเกมเดิมจะไม่บวกซ้ำ (เช็ก gk)
function addBonus_(p) {
  const all = load_();
  const c = all.classes.find(x => x.id === p.classId);
  if (!c) return {ok: false, error: 'class'};
  c.bonus = c.bonus || [];
  const date = Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyy-MM-dd');
  const gk = String(p.gameKey || '').slice(0, 60);
  const added = [], missing = [], dup = [];
  let ts = Date.now();
  (p.entries || []).slice(0, 60).forEach(e => {
    const code = String(e.code || '').trim();
    const pts = Math.max(-100, Math.min(100, Number(e.pts) || 0));
    const st = (c.students || []).find(s => String(s.code || '').trim() === code);
    if (!code || !st || !pts) { missing.push(code); return; }
    if (gk && c.bonus.some(b => b.gk === gk && b.sid === st.id)) { dup.push(code); return; }
    c.bonus.push({id: 'qz' + Math.random().toString(36).slice(2, 9), sid: st.id, pts: pts,
      reason: String(e.reason || p.reason || 'ตอบคำถาม').slice(0, 120), date: date, ts: ts++, gk: gk});
    added.push({code: code, name: st.name, pts: pts});
  });
  if (added.length) save_({classes: [c]});
  return {ok: true, cls: c.name, added: added, missing: missing, dup: dup};
}
