'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  JUNK_COLUMNS, PRESS_COLUMNS, normalizeDomain, loadDomainLists, writeList, readList, upsertCandidates, junkReason, junkDomainOf,
} = require('../src/config/domainLists');
const { classifySite, collectStats, discoverDomains } = require('../src/domains/discover');
const { isOutOfScope } = require('../src/crawler/sources');

const day = '2026-12-01';
const junkRow = (domain, extra = {}) => ({ domain, status: 'approved', category: 'spam', scope: 'all', reason: '', evidence: '',
  source: 'seed', added_at: day, updated_at: day, ...extra });
const pressRow = (domain, extra = {}) => ({ domain, status: 'approved', category: 'news', reason: '', evidence: '',
  source: 'user', added_at: day, updated_at: day, ...extra });

function tempLists(t, junk = [], press = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domain-lists-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeList(path.join(dir, 'junk-sites.csv'), JUNK_COLUMNS, junk);
  writeList(path.join(dir, 'press-sites.csv'), PRESS_COLUMNS, press);
  return dir;
}

test('domains are normalised and match their subdomains; only approved rows of the profile scope apply', t => {
  assert.equal(normalizeDomain('https://WWW.Abc.vn/x/'), 'abc.vn');
  assert.equal(normalizeDomain('m.cafef.vn'), 'cafef.vn');
  assert.equal(normalizeDomain('Daibieunhandan'), '');
  const dir = tempLists(t, [
    junkRow('spam.com'), junkRow('maybe.com', { status: 'candidate' }), junkRow('no.com', { status: 'rejected' }),
    junkRow('brand.com', { scope: 'insurance-vn', category: 'brand-owned' }), junkRow('both.vn'),
  ], [pressRow('both.vn'), pressRow('press.vn'), pressRow('later.vn', { status: 'candidate' })]);
  const generic = loadDomainLists({ dir });
  const insurance = loadDomainLists({ dir, profileName: 'insurance-vn' });
  assert.equal(generic.junkMatch('https://news.spam.com/a').domainKey, 'spam.com');
  assert.equal(generic.junkMatch('maybe.com'), null);
  assert.equal(generic.junkMatch('no.com'), null);
  assert.equal(generic.junkMatch('brand.com'), null);
  assert.equal(insurance.junkMatch('https://www.brand.com/x').category, 'brand-owned');
  // An approved press site is never junk, even when also listed as junk.
  assert.equal(generic.junkMatch('both.vn'), null);
  assert.equal(generic.isPress('https://thethao.press.vn/a'), true);
  assert.equal(generic.isPress('later.vn'), false);
  assert.equal(generic.findListed('sub.maybe.com').row.domainKey, 'maybe.com');
  const reason = junkReason(generic, 'https://ok.vn/a', 'https://spam.com/a');
  assert.equal(reason, 'Junk site list: spam.com (spam)');
  assert.equal(junkDomainOf(reason), 'spam.com');
});

test('a list saved by Excel with semicolons and empty status cells is read; empty status means approved', t => {
  const dir = tempLists(t);
  fs.writeFileSync(path.join(dir, 'junk-sites.csv'), '﻿domain;status;category\nhttps://www.junk.net/;;spam\nx.org;CANDIDATE;\n');
  const lists = loadDomainLists({ dir });
  assert.equal(lists.junkMatch('junk.net').category, 'spam');
  assert.equal(lists.junkMatch('x.org'), null);
  assert.equal(lists.junk[1].status, 'candidate');
});

test('candidates are appended or refreshed while rows the user reviewed and extra columns are kept', t => {
  const dir = tempLists(t, [junkRow('a.com', { status: 'candidate', evidence: 'urls=1' }), junkRow('b.com', { status: 'rejected' })]);
  const file = path.join(dir, 'junk-sites.csv');
  // The user adds a note column and approves a row in Excel.
  const { rows } = readList(file);
  rows[0].note = 'ok';
  writeList(file, [...JUNK_COLUMNS, 'note'], [...rows, junkRow('c.com', { status: 'approved' })]);
  const result = upsertCandidates(file, JUNK_COLUMNS, [
    { domain: 'a.com', evidence: 'urls=5' }, { domain: 'b.com', evidence: 'urls=9' },
    { domain: 'https://www.new.com/x', category: 'foreign', scope: 'all', reason: 'r', evidence: 'urls=2' },
  ], '2026-12-18');
  assert.deepEqual(result, { added: ['new.com'], updated: ['a.com'] });
  const saved = readList(file).rows;
  assert.deepEqual(saved.map(row => row.domain), ['a.com', 'b.com', 'c.com', 'new.com']);
  assert.deepEqual([saved[0].evidence, saved[0].added_at, saved[0].updated_at, saved[0].note], ['urls=5', day, '2026-12-18', 'ok']);
  assert.deepEqual([saved[1].status, saved[1].evidence, saved[1].updated_at], ['rejected', '', day]);
  assert.deepEqual([saved[3].status, saved[3].source, saved[3].added_at, saved[3].updated_at],
    ['candidate', 'discovery', '2026-12-18', '2026-12-18']);
});

const profile = { name: 'insurance-vn', localPress: { domainSuffixes: ['.vn'] },
  brands: [{ brand: 'Sun Life Viet Nam', aliases: ['Sun Life', 'AIA'] }] };
const urlRow = (domain, extra = {}) => ({ url: `https://${domain}/${Math.random()}`, status: 'fetched', rss_domain: domain,
  rss_title: 'Bảo hiểm nhân thọ tăng trưởng mạnh trong năm nay', article_id: `id_${Math.random()}`,
  article_url: `https://${domain}/a`, article_domain: domain, title: 'Bảo hiểm nhân thọ tăng trưởng mạnh trong năm nay',
  content_status: 'ok', relevance: 'rejected', ...extra });
const site = (rows, host) => collectStats(rows).find(item => item.host === host);

test('discovery rules: non-press, brand-owned, foreign and unreadable sites are junk; readable Vietnamese sites are press', () => {
  const english = { title: 'Life insurer launches a new product', rss_title: 'Life insurer launches a new product' };
  const verdict = rows => classifySite(site(rows, collectStats(rows)[0].host), profile);
  assert.equal(verdict([urlRow('login.research4life.org', { status: 'content-unverified' })]).category, 'non-press');
  assert.equal(verdict([urlRow('dictionary.cambridge.org', { status: 'pending', article_id: null })]).category, 'non-press');
  const brand = verdict([urlRow('sunlifemalaysia.com', english)]);
  assert.deepEqual([brand.category, brand.scope], ['brand-owned', 'insurance-vn']);
  // Short aliases ("AIA") are not matched inside host names (malaysia).
  assert.equal(verdict([urlRow('news.malaysia.com', english)]).category, 'foreign');
  assert.equal(verdict([1, 2, 3].map(() => urlRow('broken.vn', { status: 'content-unverified', article_id: null }))).category, 'unreadable');
  const press = verdict([1, 2, 3].map(() => urlRow('baomoi.vn')));
  assert.deepEqual([press.list, press.category], ['press', 'news']);
  assert.equal(verdict([urlRow('one.vn', { relevance: 'accepted' })]).list, 'press');
  assert.equal(verdict([urlRow('thin.vn')]), null);
  assert.equal(verdict([urlRow('vietnamese.com')]), null);
});

test('discovery skips listed sites, never proposes press as junk and refreshes its own candidates', t => {
  const dir = tempLists(t, [junkRow('gone.com', { status: 'rejected', category: 'foreign' }),
    junkRow('wait.com', { status: 'candidate', category: 'foreign', evidence: 'old' })], [pressRow('vnexpress.net')]);
  const english = { title: 'Breaking news in English', rss_title: 'Breaking news in English' };
  const rows = [
    ...[1, 2, 3].map(() => urlRow('vnexpress.net', { status: 'content-unverified', ...english })),
    urlRow('gone.com', english), urlRow('wait.com', english), urlRow('afr.com', english),
    ...[1, 2, 3].map(() => urlRow('danviet.vn')), ...[1, 2, 3].map(() => urlRow('etime.danviet.vn')),
    urlRow('news.google.com', { rss_domain: '', article_domain: '', article_url: '' }),
    urlRow('www.topcv.vn'), urlRow('careers.abc.vn'),
  ];
  const store = { publisherRows: name => { assert.equal(name, 'insurance-vn'); return rows; } };
  const lists = loadDomainLists({ dir, profileName: 'insurance-vn' });
  const result = discoverDomains(store, profile, lists, { today: '2026-12-18' });
  assert.deepEqual(result.junk, { added: ['afr.com'], updated: ['wait.com'] });
  // Career portals (careers.*) are never proposed; a single unaccepted article is not enough for press.
  assert.ok(result.press.added.includes('danviet.vn'));
  assert.ok(!result.press.added.includes('etime.danviet.vn'));
  assert.ok(!result.press.added.includes('careers.abc.vn'));
  const again = discoverDomains(store, profile, loadDomainLists({ dir, profileName: 'insurance-vn' }), { today: '2026-12-19' });
  assert.deepEqual(again, { junk: { added: [], updated: [] }, press: { added: [], updated: [] } });
});

test('export scope keeps approved press without a local suffix and drops approved junk', t => {
  const dir = tempLists(t, [junkRow('junk.vn')], [pressRow('brandsvietnam.com')]);
  const lists = loadDomainLists({ dir, profileName: 'insurance-vn' });
  const en = 'Life insurer launches a new product for customers in Vietnam';
  assert.equal(isOutOfScope(profile, { url: 'https://brandsvietnam.com/a', domain: 'brandsvietnam.com', text: en }, lists), false);
  assert.equal(isOutOfScope(profile, { url: 'https://afr.com/a', domain: 'afr.com', text: en }, lists), true);
  assert.equal(isOutOfScope(profile, { url: 'https://junk.vn/a', domain: 'junk.vn', text: 'Tiếng Việt có dấu đầy đủ' }, lists), true);
});
