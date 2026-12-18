'use strict';

/**
 * Domain discovery: sau mỗi lượt chạy, xem các site đã gặp trong store mà chưa
 * có trong lists/*.csv và đề xuất (status = candidate, chờ người dùng QC):
 *   - vào junk-sites.csv: không phải báo, báo nước ngoài, trang riêng của hãng,
 *     trang hầu như không đọc được;
 *   - vào press-sites.csv: báo tiếng Việt đọc được, có bài.
 * Quy tắc là chung cho mọi ngành; tên hãng lấy từ profile. Dòng đã duyệt hoặc
 * bị từ chối không bao giờ bị sửa; dòng candidate được cập nhật số liệu.
 */

const { JUNK_COLUMNS, PRESS_COLUMNS, normalizeDomain, matchDomain, upsertCandidates, todayVN } = require('../config/domainLists');
const { isBlocked, vietnameseRatio } = require('../crawler/sources');
const { articleIdOf } = require('../crawler/googleNewsDecode');
const { normalizeText } = require('../utils/articleClassifier');

// Hosts that serve logins, app stores, dictionaries, shops or documents, never press.
const NON_PRESS_HOST = /^(?:login|signin|sso|auth|accounts?|id|shop|store|apps?|play|dictionary|dict|translate|docs|drive)\./;
const NON_PRESS_DOMAINS = new Map(['wikipedia.org', 'wiktionary.org', 'shopee.vn', 'lazada.vn', 'tiki.vn', 'sendo.vn',
  'amazon.com', 'ebay.com', 'scribd.com', 'issuu.com', 'slideshare.net', 'github.com', 'google.com', 'apple.com',
  'microsoft.com', 'medium.com'].map(domain => [domain, domain]));
const UNREADABLE_STATUSES = new Set(['not-article', 'content-unverified']);
const CHECKED_STATUSES = new Set(['fetched', 'not-article', 'content-unverified', 'date-unverified', 'failed']);
const MIN_BRAND_KEY = 5;
const FOREIGN_MAX_VI = 0.1;
const PRESS_MIN_VI = 0.3;
const UNREADABLE_MIN_CHECKED = 3;
const UNREADABLE_MIN_RATE = 0.8;
const PRESS_MIN_ARTICLES = 3;
const PRESS_MAX_UNREADABLE = 0.3;

function hostFor(row) {
  const host = normalizeDomain(row.article_domain) || normalizeDomain(row.article_url) || normalizeDomain(row.rss_domain) ||
    (articleIdOf(row.url) ? '' : normalizeDomain(row.url));
  return /(^|\.)google\.[a-z.]+$/.test(host) ? '' : host;
}

/** Số liệu theo site từ các URL trong store (store.publisherRows). */
function collectStats(rows) {
  const sites = new Map();
  for (const row of rows) {
    const host = hostFor(row);
    if (!host) continue;
    if (!sites.has(host)) {
      sites.set(host, { host, urls: 0, checked: 0, fetched: 0, unreadable: 0, articles: new Set(), accepted: new Set(),
        rejected: new Set(), titles: [], sample: '' });
    }
    const site = sites.get(host);
    site.urls++;
    if (CHECKED_STATUSES.has(row.status)) site.checked++;
    if (row.status === 'fetched') site.fetched++;
    if (UNREADABLE_STATUSES.has(row.status)) site.unreadable++;
    if (row.article_id && row.content_status === 'ok') site.articles.add(row.article_id);
    if (row.relevance === 'accepted') site.accepted.add(row.article_id);
    if (row.relevance === 'rejected') site.rejected.add(row.article_id);
    const title = row.title || row.rss_title;
    if (title && site.titles.length < 30) site.titles.push(title);
    const sample = row.article_url || (articleIdOf(row.url) ? '' : row.url);
    if (!site.sample && sample) site.sample = sample;
  }
  for (const site of sites.values()) {
    site.vi = site.titles.length ? vietnameseRatio(site.titles.join(' ')) : null;
  }
  return [...sites.values()];
}

function evidenceOf(site) {
  return [`urls=${site.urls}`, `checked=${site.checked}`, `fetched=${site.fetched}`, `unreadable=${site.unreadable}`,
    `accepted=${site.accepted.size}`, `rejected=${site.rejected.size}`,
    `vi_title=${site.vi == null ? 'n/a' : site.vi.toFixed(2)}`,
    site.sample ? `sample=${site.sample}` : `sample_title=${site.titles[0] || ''}`].join('; ');
}

/** Tên hãng/alias của profile, viết liền không dấu ("sunlife"), đủ dài để không khớp nhầm. */
function brandKeys(profile) {
  const keys = new Map();
  for (const def of profile.brands || []) {
    for (const name of [def.brand, ...(def.aliases || [])]) {
      const key = normalizeText(name).replace(/\s+/g, '');
      if (key.length >= MIN_BRAND_KEY && !keys.has(key)) keys.set(key, def.brand);
    }
  }
  return keys;
}

/**
 * Đề xuất cho một site, hoặc null khi chưa đủ dấu hiệu.
 * @returns {{list:'junk'|'press', category:string, scope?:string, reason:string}|null}
 */
function classifySite(site, profile, keys = brandKeys(profile)) {
  const { host } = site;
  const suffixes = profile.localPress?.domainSuffixes || [];
  const hasSuffix = list => list.some(suffix => `.${host}`.endsWith(suffix.startsWith('.') ? suffix : `.${suffix}`));
  if (NON_PRESS_HOST.test(host) || matchDomain(host, NON_PRESS_DOMAINS)) {
    return { list: 'junk', category: 'non-press', scope: 'all', reason: 'Đăng nhập, app store, từ điển, mua sắm hoặc tài liệu: không phải báo' };
  }
  const compact = host.replace(/[.-]/g, '');
  for (const [key, brand] of keys) {
    if (compact.includes(key)) {
      return { list: 'junk', category: 'brand-owned', scope: profile.name,
        reason: `Tên miền chứa tên hãng "${brand}": trang riêng của hãng, không phải báo` };
    }
  }
  if (suffixes.length && !hasSuffix(suffixes) && site.vi != null && site.vi < FOREIGN_MAX_VI) {
    return { list: 'junk', category: 'foreign', scope: 'all',
      reason: `Không có đuôi ${suffixes.join('/')} và tiêu đề không phải tiếng Việt: báo nước ngoài` };
  }
  const unreadableRate = site.checked ? site.unreadable / site.checked : 0;
  if (site.checked >= UNREADABLE_MIN_CHECKED && unreadableRate >= UNREADABLE_MIN_RATE && !site.accepted.size) {
    return { list: 'junk', category: 'unreadable', scope: 'all',
      reason: `${site.unreadable}/${site.checked} link không phải bài hoặc không đọc được, chưa có bài nào được nhận ` +
        '(nếu đây là báo thật thì crawler đọc trang lỗi: chọn rejected)' };
  }
  const vietnamese = hasSuffix(suffixes.length ? suffixes : ['.vn']) || (site.vi != null && site.vi >= PRESS_MIN_VI);
  if (vietnamese && (site.articles.size >= PRESS_MIN_ARTICLES || site.accepted.size >= 1) &&
      site.checked && unreadableRate < PRESS_MAX_UNREADABLE) {
    return { list: 'press', category: 'news',
      reason: `Báo tiếng Việt: ${site.articles.size} bài đọc được, ${site.accepted.size} bài được nhận` };
  }
  return null;
}

/**
 * Chạy discovery cho một profile và ghi đề xuất vào lists/*.csv.
 * @returns {{junk:{added:string[], updated:string[]}, press:{added:string[], updated:string[]}}}
 */
function discoverDomains(store, profile, lists, { today = todayVN() } = {}) {
  const keys = brandKeys(profile);
  const junk = [];
  const press = [];
  for (const site of collectStats(store.publisherRows(profile.name))) {
    const listed = lists.findListed(site.host);
    // Listed already (any status), or a subdomain of a listed site: only an exact candidate row is refreshed.
    if (listed && !(listed.row.domainKey === site.host && listed.row.status === 'candidate')) continue;
    if (!listed && isBlocked(site.host, lists)) continue;
    const evidence = evidenceOf(site);
    if (listed) {
      (listed.list === 'junk' ? junk : press).push({ domain: site.host, evidence });
      continue;
    }
    const decision = classifySite(site, profile, keys);
    if (!decision) continue;
    const row = { domain: site.host, category: decision.category, scope: decision.scope, reason: decision.reason,
      evidence, source: 'discovery', urls: site.urls, articles: site.articles.size };
    (decision.list === 'junk' ? junk : press).push(row);
  }
  // A subdomain proposed together with its parent (etime.danviet.vn, danviet.vn) is covered by the parent.
  for (const rows of [junk, press]) {
    const proposed = new Map(rows.map(row => [row.domain, row]));
    const covered = rows.filter(row => {
      const labels = row.domain.split('.');
      return labels.slice(1, -1).some((_, index) => proposed.has(labels.slice(index + 1).join('.')));
    });
    for (const row of covered) rows.splice(rows.indexOf(row), 1);
  }
  // New rows: the strongest evidence first.
  junk.sort((a, b) => String(a.category || '').localeCompare(String(b.category || '')) || (b.urls || 0) - (a.urls || 0));
  press.sort((a, b) => (b.articles || 0) - (a.articles || 0));
  const strip = rows => rows.map(({ urls, articles, ...row }) => row);
  return {
    junk: upsertCandidates(lists.junkFile, JUNK_COLUMNS, strip(junk), today),
    press: upsertCandidates(lists.pressFile, PRESS_COLUMNS, strip(press), today),
  };
}

module.exports = { discoverDomains, classifySite, collectStats, brandKeys, evidenceOf };
