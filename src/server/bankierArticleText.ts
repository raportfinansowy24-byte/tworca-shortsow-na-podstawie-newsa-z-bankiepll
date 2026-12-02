export interface BankierArticleText {
  text: string;
  source: 'json-ld' | 'article-html' | 'rss-content';
  characterCount: number;
}

export interface BankierArticleSourceFields {
  title?: string | null;
  description?: string | null;
  summary?: string | null;
  articleText?: string | null;
}

/**
 * Canonical evidence corpus passed to both storyboard QA and render preflight.
 * Keep every source fragment, especially the fetched article body, identical
 * across the two gates so an accepted quote cannot disappear before rendering.
 */
export function buildBankierSourceEvidenceText(article: BankierArticleSourceFields): string {
  return [article.title, article.description, article.summary, article.articleText]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join('\n');
}

const MIN_ARTICLE_TEXT_LENGTH = 400;
const MAX_ARTICLE_HTML_BYTES = 3_000_000;
const MAX_ARTICLE_TEXT_LENGTH = 18_000;

function decodeHtmlEntities(value: string): string {
  // Decode each entity exactly once; chained replacements can double-unescape
  // sequences such as &amp;lt; into markup.
  return value.replace(/&(?:nbsp;|#160;|amp;|quot;|apos;|#39;|lt;|gt;|#\d+;|#x[\da-f]+;)/gi, (entity) => {
    const normalized = entity.toLowerCase();
    if (normalized === '&nbsp;' || normalized === '&#160;') return ' ';
    if (normalized === '&amp;') return '&';
    if (normalized === '&quot;') return '"';
    if (normalized === '&apos;' || normalized === '&#39;') return "'";
    if (normalized === '&lt;') return '<';
    if (normalized === '&gt;') return '>';
    const decimal = normalized.match(/^&#(\d+);$/);
    const hexadecimal = normalized.match(/^&#x([\da-f]+);$/);
    const codePoint = decimal
      ? Number(decimal[1])
      : hexadecimal
        ? Number.parseInt(hexadecimal[1], 16)
        : 0;
    return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
      ? String.fromCodePoint(codePoint)
      : ' ';
  });
}

export async function readResponseTextLimited(
  response: Response,
  maxBytes = MAX_ARTICLE_HTML_BYTES
): Promise<string> {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel();
    throw new Error('Strona artykułu Bankier.pl przekracza limit rozmiaru.');
  }
  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new Error('Strona artykułu Bankier.pl przekracza limit rozmiaru.');
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      totalBytes += result.value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error('Strona artykułu Bankier.pl przekracza limit rozmiaru.');
      }
      chunks.push(result.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(combined);
}

function cleanArticleHtml(value: string): string {
  return decodeHtmlEntities(
    value
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|noscript|svg|iframe|nav|header|footer|aside|form|button|h1)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|section|h[1-6]|li|article)\s*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[\t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim()
    .slice(0, MAX_ARTICLE_TEXT_LENGTH);
}

export function extractBankierRssArticleText(value: string): BankierArticleText | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const text = cleanArticleHtml(value);
  if (text.length < MIN_ARTICLE_TEXT_LENGTH) return null;
  return { text, source: 'rss-content', characterCount: text.length };
}

function collectJsonLdArticleBodies(value: unknown, output: string[], depth = 0): void {
  if (depth > 12 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item) => collectJsonLdArticleBodies(item, output, depth + 1));
    return;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.articleBody === 'string') output.push(record.articleBody);
  for (const [key, nested] of Object.entries(record)) {
    if (key !== 'articleBody') collectJsonLdArticleBodies(nested, output, depth + 1);
  }
}

function longestUsableText(values: string[]): string | null {
  const cleaned = values
    .map((value) => cleanArticleHtml(value))
    .filter((value) => value.length >= MIN_ARTICLE_TEXT_LENGTH)
    .sort((left, right) => right.length - left.length);
  return cleaned[0] || null;
}

/**
 * Extracts article body text only. RSS/meta descriptions are deliberately not
 * accepted as a substitute: they are too short to ground an eight-scene script.
 */
export function extractBankierArticleText(html: string): BankierArticleText | null {
  if (typeof html !== 'string' || html.length === 0 || html.length > MAX_ARTICLE_HTML_BYTES) return null;

  const jsonLdBodies: string[] = [];
  for (const match of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      collectJsonLdArticleBodies(JSON.parse(match[1]), jsonLdBodies);
    } catch {
      // Ignore malformed JSON-LD blocks and continue with article markup.
    }
  }
  const jsonLdText = longestUsableText(jsonLdBodies);
  if (jsonLdText) {
    return { text: jsonLdText, source: 'json-ld', characterCount: jsonLdText.length };
  }

  const containers: string[] = [];
  for (const match of html.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article\s*>/gi)) {
    containers.push(match[1]);
  }
  for (const match of html.matchAll(/<(?:div|section)\b[^>]*(?:itemprop\s*=\s*["']articleBody["']|class\s*=\s*["'][^"']*(?:article[-_ ]?(?:body|content|text)|news[-_ ]?content)[^"']*["'])[^>]*>([\s\S]*?)<\/(?:div|section)\s*>/gi)) {
    containers.push(match[1]);
  }

  const paragraphs = containers.flatMap((container) =>
    [...container.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p\s*>/gi)].map((match) => match[1])
  );
  const candidateBodies = [...containers, paragraphs.join('\n')];
  const articleText = longestUsableText(candidateBodies);
  return articleText
    ? { text: articleText, source: 'article-html', characterCount: articleText.length }
    : null;
}

function isBankierHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'bankier.pl' || host.endsWith('.bankier.pl');
}

export async function fetchBankierArticleText(
  articleUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<BankierArticleText> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(articleUrl);
  } catch {
    throw new Error('Nieprawidłowy adres artykułu Bankier.pl.');
  }
  if (parsedUrl.protocol !== 'https:' || !isBankierHost(parsedUrl.hostname)) {
    throw new Error('Pobieranie pełnej treści jest dozwolone wyłącznie z HTTPS Bankier.pl.');
  }

  let requestUrl = parsedUrl;
  let response: Response | null = null;
  const requestSignal = AbortSignal.timeout(10_000);
  for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
    response = await fetchImpl(requestUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml'
      },
      signal: requestSignal
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) throw new Error('Bankier.pl zwrócił przekierowanie bez adresu docelowego.');
    const nextUrl = new URL(location, requestUrl);
    if (nextUrl.protocol !== 'https:' || !isBankierHost(nextUrl.hostname)) {
      throw new Error('Bankier.pl próbował przekierować poza dozwoloną domenę; żądanie zablokowano.');
    }
    if (redirectCount === 3) throw new Error('Przekroczono limit przekierowań artykułu Bankier.pl.');
    requestUrl = nextUrl;
  }
  if (!response) throw new Error('Nie udało się pobrać artykułu Bankier.pl.');
  if (!response.ok) {
    throw new Error('Bankier.pl zwrócił HTTP ' + response.status + ' podczas pobierania pełnej treści artykułu.');
  }
  const finalUrl = new URL(response.url || requestUrl.toString());
  if (finalUrl.protocol !== 'https:' || !isBankierHost(finalUrl.hostname)) {
    throw new Error('Adres końcowy artykułu jest poza dozwoloną domeną Bankier.pl; pobieranie przerwane.');
  }

  const html = await readResponseTextLimited(response);
  const extracted = extractBankierArticleText(html);
  if (!extracted) {
    throw new Error('Nie znaleziono pełnej treści artykułu Bankier.pl (min. ' + MIN_ARTICLE_TEXT_LENGTH + ' znaków). Nie używam samego opisu RSS jako źródła faktów.');
  }
  return extracted;
}
