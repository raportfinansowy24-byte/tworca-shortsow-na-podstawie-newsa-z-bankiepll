import assert from 'node:assert/strict';
import { buildBankierSourceEvidenceText, extractBankierArticleText, extractBankierRssArticleText, fetchBankierArticleText, readResponseTextLimited } from '../src/server/bankierArticleText';

const articleBody = [
  'Szef BlackRock przedstawił ocenę inwestycji w infrastrukturę sztucznej inteligencji.',
  'Wskazał, że centra danych wymagają znacznych nakładów kapitałowych oraz dostępu do energii.',
  'Rozwój infrastruktury AI przyciąga inwestorów z wielu sektorów gospodarki.',
  'Według artykułu wydatki obejmują serwery, sieci energetyczne i nowe obiekty centrów danych.',
  'Materiał opisuje także wyzwania związane z dostępnością energii oraz tempem rozbudowy infrastruktury.',
  'Tekst podkreśla, że inwestycje obejmują długi łańcuch dostaw i wiele różnych przedsiębiorstw.'
].join(' ');

const rssFullText = extractBankierRssArticleText('<p>' + articleBody + '</p>');
assert.equal(rssFullText?.source, 'rss-content');
assert.equal(rssFullText?.text, articleBody);
assert.equal(extractBankierRssArticleText('Krótki opis RSS'), null);

const jsonLd = extractBankierArticleText(
  '<html><head><meta name="description" content="Krótki opis RSS.">' +
  '<script type="application/ld+json">' +
  JSON.stringify({ '@type': 'NewsArticle', headline: 'BlackRock', articleBody }) +
  '</script></head><body></body></html>'
);
assert.equal(jsonLd?.source, 'json-ld');
assert.equal(jsonLd?.text, articleBody);
assert.ok((jsonLd?.characterCount || 0) >= 400);

const renderEvidenceText = buildBankierSourceEvidenceText({
  title: 'BlackRock',
  description: 'Krótki opis z RSS.',
  articleText: articleBody
});
assert.ok(renderEvidenceText.includes(articleBody), 'render preflight corpus must retain the full fetched article');
assert.ok(renderEvidenceText.includes('Krótki opis z RSS.'));
assert.equal(
  buildBankierSourceEvidenceText({ title: 'Tytuł', articleText: '  ' }),
  'Tytuł',
  'empty article text must not add blank evidence entries'
);
const encodedArticle = articleBody + ' W tekście zachowano dosłowny zapis &amp;lt;literal&amp;gt; oraz encję &amp;amp;.' .repeat(4);
const decodedOnce = extractBankierArticleText(
  '<html><script type="application/ld+json">' +
  JSON.stringify({ '@type': 'NewsArticle', articleBody: encodedArticle }) +
  '</script></html>'
);
assert.ok(decodedOnce?.text.includes('&lt;literal&gt;'));
assert.ok(!decodedOnce?.text.includes('<literal>'), 'HTML entities must not be decoded twice');

const paragraphBreak = articleBody.indexOf(' ', 250);
const articleHtml = extractBankierArticleText(
  '<html><body><article><h1>BlackRock</h1>' +
  '<p>' + articleBody.slice(0, paragraphBreak) + '</p><p>' + articleBody.slice(paragraphBreak + 1) + '</p>' +
  '</article></body></html>'
);
assert.equal(articleHtml?.source, 'article-html');
assert.equal(articleHtml?.text.replace(/\n/g, ' '), articleBody);

assert.equal(
  extractBankierArticleText('<html><head><meta name="description" content="' + articleBody + '"></head><body></body></html>'),
  null,
  'meta/RSS descriptions must not be accepted as article body'
);
assert.equal(extractBankierArticleText('<html><article><p>Za krótki tekst.</p></article></html>'), null);

let requestedUrl = '';
const fetched = await fetchBankierArticleText(
  'https://www.bankier.pl/wiadomosc/test',
  async (input) => {
    requestedUrl = String(input);
    return new Response(
      '<html><script type="application/ld+json">' +
      JSON.stringify({ '@type': 'NewsArticle', articleBody }) +
      '</script></html>',
      { status: 200, headers: { 'content-type': 'text/html' } }
    );
  }
);
assert.equal(requestedUrl, 'https://www.bankier.pl/wiadomosc/test');
assert.equal(fetched.text, articleBody);

let streamCancelled = false;
const oversizedStream = new Response(new ReadableStream<Uint8Array>({
  start(controller) {
    controller.enqueue(new TextEncoder().encode('12345'));
  },
  cancel() {
    streamCancelled = true;
  }
}));
await assert.rejects(() => readResponseTextLimited(oversizedStream, 4), /przekracza limit rozmiaru/);
assert.equal(streamCancelled, true, 'oversized response stream must be cancelled immediately');
await assert.rejects(
  () => readResponseTextLimited(new Response('12345', { headers: { 'content-length': '5' } }), 4),
  /przekracza limit rozmiaru/
);

await assert.rejects(
  () => fetchBankierArticleText('https://evil.example/wiadomosc/test', async () => new Response('')),
  /wyłącznie z HTTPS Bankier.pl/
);
await assert.rejects(
  () => fetchBankierArticleText('http://www.bankier.pl/wiadomosc/test', async () => new Response('')),
  /wyłącznie z HTTPS Bankier.pl/
);
let redirectRequests = 0;
await assert.rejects(
  () => fetchBankierArticleText('https://www.bankier.pl/wiadomosc/test', async () => {
    redirectRequests += 1;
    return new Response(null, { status: 302, headers: { location: 'https://evil.example/collect' } });
  }),
  /przekierować poza dozwoloną domenę/
);
assert.equal(redirectRequests, 1, 'external redirect must be rejected before making a second request');
await assert.rejects(
  () => fetchBankierArticleText('https://www.bankier.pl/wiadomosc/test', async () =>
    new Response('<html><meta name="description" content="Short RSS summary"></html>', { status: 200 })
  ),
  /Nie znaleziono pełnej treści/
);
await assert.rejects(
  () => fetchBankierArticleText('https://www.bankier.pl/wiadomosc/test', async () =>
    new Response('Blocked', { status: 403 })
  ),
  /HTTP 403/
);

console.log('Bankier full article text extraction tests passed');
