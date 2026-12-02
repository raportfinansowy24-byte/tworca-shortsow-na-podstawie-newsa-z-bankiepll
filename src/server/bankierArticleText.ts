export interface BankierArticleText {
  text: string;
  source: 'json-ld' | 'article-html';
  characterCount: number;
}

const MIN_ARTICLE_TEXT_LENGTH = 400;
const MAX_ARTICLE_HTML_BYTES = 3_000_000;
const MAX_ARTICLE_TEXT_LENGTH = 18_000;

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_match, decimal: string) => {
      const codePoint = Number(decimal);
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : ' ';
    })
    .replace(/&#x([\da-f]+);/gi, (_match, hex: string) => {
      const codePoint = Number.parseInt(hex, 16);
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : ' ';
    });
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
  for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
    response = await fetchImpl(requestUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml'
      },
      signal: AbortSignal.timeout(10_000)
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get('location');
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

  const html = await response.text();
  if (html.length > MAX_ARTICLE_HTML_BYTES) {
    throw new Error('Strona artykułu Bankier.pl przekracza limit rozmiaru.');
  }
  const extracted = extractBankierArticleText(html);
  if (!extracted) {
    throw new Error('Nie znaleziono pełnej treści artykułu Bankier.pl (min. ' + MIN_ARTICLE_TEXT_LENGTH + ' znaków). Nie używam samego opisu RSS jako źródła faktów.');
  }
  return extracted;
}
