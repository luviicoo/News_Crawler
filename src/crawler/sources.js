'use strict';

const { isHomepageUrl } = require('../parser/urlParser');
const { hostOf, inDomains, getDomainLists } = require('../config/domainLists');

// Social networks, job boards, spam mirrors and other non-press sites live in
// lists/junk-sites.csv (QC'd by the user; see src/config/domainLists.js).
// Company career portals: careers.<x>, jobs.<x>, tuyendung.<x>, vieclam.<x>.
const JOB_HOST = /^(?:careers?|jobs?|tuyendung|tuyen-dung|vieclam|viec-lam)\./;

/** Not press: a career portal, or an approved junk site of scope `all`. */
function isBlocked(url, lists = getDomainLists()) {
  const host = hostOf(url);
  if (!host) return false;
  if (JOB_HOST.test(host)) return true;
  return Boolean(lists.junkMatch(host));
}

const isListing = url => isHomepageUrl(url) || /\/(?:tags?|authors?|search|tim-kiem)(?:\/|\?|$)|\.pdf(?:\?|$)/i.test(url);

// Letters only Vietnamese uses (lowercase NFC); English or other foreign text has almost none.
const VI_LETTERS = /[ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/gu;
const MIN_VIETNAMESE_RATIO = 0.1;

function vietnameseRatio(text) {
  const value = String(text || '').normalize('NFC').toLowerCase().slice(0, 5000);
  const letters = (value.match(/\p{L}/gu) || []).length;
  return letters ? (value.match(VI_LETTERS) || []).length / letters : 0;
}

/**
 * Publisher scope of a profile: `excludeDomains` and approved junk sites (with
 * their subdomains) are dropped; approved press sites are always kept; with
 * `localPress`, another publisher outside its `domainSuffixes` is kept only when
 * the article is written in Vietnamese (foreign press is dropped).
 */
function isOutOfScope(profile, { url, domain, text }, lists = getDomainLists({ profileName: profile.name })) {
  const host = hostOf(domain || url) || hostOf(url);
  if (!host) return false;
  if (inDomains(host, new Set(profile.excludeDomains || []))) return true;
  if (lists.junkMatch(host) || lists.junkMatch(url)) return true;
  if (lists.isPress(host)) return false;
  const local = profile.localPress;
  if (!local) return false;
  if ((local.domainSuffixes || []).some(suffix => `.${host}`.endsWith(suffix.startsWith('.') ? suffix : `.${suffix}`))) return false;
  return vietnameseRatio(text) < MIN_VIETNAMESE_RATIO;
}

module.exports = { isBlocked, isListing, isOutOfScope, vietnameseRatio };
