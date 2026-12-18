'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');
const { extractArticleContent } = require('../src/crawler/article');

test('article content excludes related stories even inside a broad articleBody wrapper', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const body = 'Hàng chục tấn nông sản tồn đọng vì dịch bệnh. '.repeat(20);
    await page.setContent(`<div itemprop="articleBody">
      <article class="article-detail"><h1>Tin nông sản</h1><div>${body}</div>
        <div class="tin-lien-quan"><article>Prudential đóng góp quỹ vaccine</article></div>
      </article><article>Prudential mở văn phòng</article>
      <script type="text/template">Prudential trong mẫu ẩn</script></div>`);
    const content = await extractArticleContent(page);
    assert.ok(content.includes('nông sản tồn đọng'));
    assert.ok(!content.includes('Prudential'));

    await page.setContent(`<div itemprop="articleBody"><article>Prudential ở tin liên quan</article>
      <div class="fck_detail">${body} Công ty Prudential Việt Nam giới thiệu sản phẩm mới.
        <aside>Prudential Financial ở Mỹ</aside></div></div>`);
    const actual = await extractArticleContent(page);
    assert.ok(actual.includes('Prudential Việt Nam giới thiệu'));
    assert.ok(!actual.includes('tin liên quan'));
    assert.ok(!actual.includes('Financial'));

    await page.setContent(`<main><div class="__MASTERCMS_CONTENT">${body}
      FWD Việt Nam hợp tác BVBank.</div><div class="article-content">
      Bảo Việt ở bản tin bên cạnh. ${'Tin khác '.repeat(100)}</div></main>`);
    const masterCms = await extractArticleContent(page);
    assert.ok(masterCms.includes('FWD Việt Nam hợp tác BVBank'));
    assert.ok(!masterCms.includes('Bảo Việt'));
  } finally {
    await browser.close();
  }
});

test('publish date is read from malformed JSON-LD before falling back to page text', async () => {
  const { extractPublishDate } = require('../src/parser/dateParser');
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<script type="application/ld+json">{ "@type": "NewsArticle",
      "datePublished": "2026-10-06T11:30:00.000+07:00", "hasPart": [ , ] }</script>
      <aside>Tin khác 17/10/2025</aside><p>Nội dung bài.</p>`);
    assert.equal(await extractPublishDate(page, 'https://example.vn/bai-viet-123.html'), '2026-10-06T04:30:00.000Z');
  } finally {
    await browser.close();
  }
});

test('inline scripts and styles are not page text on a static page', async () => {
  const { createStaticPage } = require('../src/crawler/httpFetch');
  const { extractPublishDate } = require('../src/parser/dateParser');
  const { isCaptchaPage } = require('../src/crawler/captcha');
  const html = '<html><head><title>Bài viết về bảo hiểm nhân thọ</title></head><body>' +
    '<script>window.cfg = { build: "2020-01-01", widget: "unusual traffic" };</script><style>.x{}</style>' +
    '<p>Hà Nội, ngày 15 tháng 3 năm 2024. Nội dung bài viết.</p></body></html>';
  const page = createStaticPage(html, 'https://example.vn/bai-viet');
  assert.equal(await page.evaluate(() => document.body.innerText), 'Hà Nội, ngày 15 tháng 3 năm 2024. Nội dung bài viết.');
  assert.match(await extractPublishDate(page, 'https://example.vn/bai-viet'), /^2024-03-1[45]/);
  assert.equal(await isCaptchaPage(page), false);
});
