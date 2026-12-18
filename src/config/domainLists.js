'use strict';

/**
 * Danh sách site để QC (lists/*.csv, mở bằng Excel/Sheets):
 *   junk-sites.csv   site rác: social, việc làm, spam, không phải báo, báo nước
 *                    ngoài, trang riêng của hãng, trang không đọc được
 *   press-sites.csv  báo chính thống
 *
 * Cột `status`: approved (dùng để lọc) | candidate (discovery đề xuất, chờ QC)
 * | rejected (QC bảo sai; discovery không đề xuất lại). Ô status trống = approved
 * (dòng người dùng tự thêm). Chỉ dòng approved có tác dụng. Một domain khớp cả
 * tên miền con của nó. Cột `scope` của junk-sites.csv: `all` (trống) hoặc tên
 * profile, cho trang chỉ là rác với một profile (ví dụ trang riêng của một hãng).
 */

const fs = require('fs');
const path = require('path');
const { parseCsv } = require('../output/csvRead');
const { BOM, escapeCsvField } = require('../output/artifacts');
const { extractHostname } = require('../parser/urlParser');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const JUNK_FILE = 'junk-sites.csv';
const PRESS_FILE = 'press-sites.csv';
const JUNK_COLUMNS = ['domain', 'status', 'category', 'scope', 'reason', 'evidence', 'source', 'added_at', 'updated_at'];
const PRESS_COLUMNS = ['domain', 'status', 'category', 'reason', 'evidence', 'source', 'added_at', 'updated_at'];
const STATUSES = new Set(['approved', 'candidate', 'rejected']);
const DOMAIN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

const hostOf = value => extractHostname(value).replace(/^(?:www|m)\./, '');

/** "https://www.Abc.vn/x" → "abc.vn"; '' nếu không phải tên miền. */
function normalizeDomain(value) {
  const host = hostOf(String(value || '').trim().replace(/\/+$/, '').replace(/\.$/, ''));
  return DOMAIN.test(host) ? host : '';
}

/** Mục khớp với host hoặc một tên miền cha của nó trong `map` (domain → mục). */
function matchDomain(host, map) {
  if (!host) return null;
  const labels = host.split('.');
  for (let index = 0; index < labels.length - 1; index++) {
    const entry = map.get(labels.slice(index).join('.'));
    if (entry) return entry;
  }
  return null;
}

/** Tập tên miền → khớp cả tên miền con (dùng cho excludeDomains của profile). */
const inDomains = (host, domains) => Boolean(matchDomain(host, new Map([...domains].map(domain => [domain, true]))));

function defaultDir() {
  return path.resolve(PROJECT_ROOT, process.env.DOMAIN_LISTS_DIR || 'lists');
}

function readList(file) {
  if (!fs.existsSync(file)) return { header: [], rows: [] };
  const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const delimiter = firstLine.includes(';') && !firstLine.includes(',') ? ';' : ',';
  const header = firstLine.split(delimiter).map(name => name.trim().toLowerCase());
  const rows = parseCsv(text, delimiter).map(raw => {
    const row = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key.trim().toLowerCase(), String(value ?? '').trim()]));
    row.status = (row.status || 'approved').toLowerCase();
    if (!STATUSES.has(row.status)) row.status = 'candidate';
    row.scope = (row.scope || '').toLowerCase();
    row.domainKey = normalizeDomain(row.domain);
    return row;
  });
  return { header, rows };
}

/**
 * @param {object} [options]
 * @param {string} [options.dir]          thư mục chứa hai file (mặc định lists/)
 * @param {string} [options.profileName]  dòng rác có scope là profile này cũng được dùng
 */
function loadDomainLists({ dir = defaultDir(), profileName = '' } = {}) {
  const junkFile = path.join(dir, JUNK_FILE);
  const pressFile = path.join(dir, PRESS_FILE);
  const junk = readList(junkFile).rows;
  const press = readList(pressFile).rows;
  const profile = String(profileName || '').toLowerCase();
  const approvedJunk = new Map();
  for (const row of junk) {
    if (row.domainKey && row.status === 'approved' && (!row.scope || row.scope === 'all' || row.scope === profile)) {
      approvedJunk.set(row.domainKey, row);
    }
  }
  const approvedPress = new Map(press.filter(row => row.domainKey && row.status === 'approved').map(row => [row.domainKey, row]));
  // Every listed domain, whatever its status or scope: discovery does not propose these again.
  const listed = new Map();
  for (const row of junk) if (row.domainKey) listed.set(row.domainKey, { list: 'junk', row });
  for (const row of press) if (row.domainKey && !listed.has(row.domainKey)) listed.set(row.domainKey, { list: 'press', row });

  const junkMatch = value => matchDomain(hostOf(value), approvedJunk);
  return {
    dir, junkFile, pressFile, junk, press, profileName: profile,
    /** Mục rác đã duyệt khớp URL/host, hoặc null. Báo chính thống không bao giờ là rác. */
    junkMatch: value => (matchDomain(hostOf(value), approvedPress) ? null : junkMatch(value)),
    isPress: value => Boolean(matchDomain(hostOf(value), approvedPress)),
    findListed: value => matchDomain(hostOf(value), listed),
  };
}

// Cached per directory and profile, reloaded when either file changes on disk.
const cache = new Map();
function mtimes(dir) {
  return [JUNK_FILE, PRESS_FILE].map(name => {
    try { return fs.statSync(path.join(dir, name)).mtimeMs; } catch (_) { return 0; }
  }).join(':');
}
function getDomainLists({ dir = defaultDir(), profileName = '' } = {}) {
  const key = `${dir}|${String(profileName || '').toLowerCase()}`;
  const stamp = mtimes(dir);
  const cached = cache.get(key);
  if (cached && cached.stamp === stamp) return cached.lists;
  const lists = loadDomainLists({ dir, profileName });
  cache.set(key, { stamp, lists });
  return lists;
}

/** "Junk site list: abc.vn (foreign)" cho URL thuộc site rác đã duyệt; '' nếu không. */
function junkReason(lists, ...values) {
  for (const value of values) {
    const entry = value && lists.junkMatch(value);
    if (entry) return `Junk site list: ${entry.domainKey} (${entry.category || 'junk'})`;
  }
  return '';
}
const junkDomainOf = error => (/^Junk site list: (\S+)/.exec(String(error || '')) || [])[1] || '';

function writeList(file, columns, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = [columns.join(','), ...rows.map(row => columns.map(column => escapeCsvField(row[column] ?? '')).join(','))];
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${BOM}${lines.join('\n')}\n`, 'utf8');
  fs.renameSync(temp, file);
}

/**
 * Thêm/cập nhật dòng `candidate` theo domain. File được đọc lại ngay trước khi
 * ghi, nên phần người dùng vừa sửa được giữ nguyên: dòng approved/rejected không
 * bao giờ bị đổi, dòng cũ giữ thứ tự và `added_at`, dòng mới thêm ở cuối.
 * @returns {{added:string[], updated:string[]}}
 */
function upsertCandidates(file, columns, candidates, today) {
  const { header, rows } = readList(file);
  const allColumns = [...columns, ...header.filter(name => name && !columns.includes(name))];
  const byDomain = new Map(rows.filter(row => row.domainKey).map(row => [row.domainKey, row]));
  const added = [];
  const updated = [];
  for (const candidate of candidates) {
    const domain = normalizeDomain(candidate.domain);
    if (!domain) continue;
    const existing = byDomain.get(domain);
    if (!existing) {
      const row = { ...candidate, domain, status: 'candidate', source: candidate.source || 'discovery',
        added_at: today, updated_at: today };
      rows.push(row);
      byDomain.set(domain, row);
      added.push(domain);
    } else if (existing.status === 'candidate' && existing.evidence !== candidate.evidence) {
      Object.assign(existing, { evidence: candidate.evidence, updated_at: today });
      updated.push(domain);
    }
  }
  if (added.length || updated.length || !fs.existsSync(file)) writeList(file, allColumns, rows);
  return { added, updated };
}

/** Ngày hôm nay theo giờ Việt Nam, YYYY-MM-DD. */
const todayVN = (now = Date.now()) => new Date(now + 7 * 3600000).toISOString().slice(0, 10);

module.exports = {
  JUNK_FILE, PRESS_FILE, JUNK_COLUMNS, PRESS_COLUMNS,
  hostOf, normalizeDomain, matchDomain, inDomains,
  defaultDir, readList, writeList, loadDomainLists, getDomainLists, upsertCandidates,
  junkReason, junkDomainOf, todayVN,
};
