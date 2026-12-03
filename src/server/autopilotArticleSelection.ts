export interface AutopilotArticleTextSource {
  text: string;
  source: string;
  characterCount: number;
}

export interface AutopilotArticleCandidate {
  title?: string;
  link?: string;
  url?: string;
  articleText?: string;
}

export interface AutopilotCandidateSelection<TArticle, TViralityScore> {
  selectedArticle: TArticle;
  viralityScore: TViralityScore;
  selectionSource: string;
}

export interface AccessibleAutopilotArticle<TArticle, TViralityScore> {
  candidate: TArticle;
  viralityScore: TViralityScore;
  selectionSource: string;
  articleSource: AutopilotArticleTextSource;
}

export interface SelectAccessibleAutopilotArticleOptions<
  TArticle extends AutopilotArticleCandidate,
  TViralityScore
> {
  articles: TArticle[];
  maxSourceAttempts?: number;
  isBlocked: (articleUrl: string) => boolean;
  selectCandidate: (eligibleArticles: TArticle[]) => Promise<AutopilotCandidateSelection<TArticle, TViralityScore>>;
  extractRssArticleText: (value: string) => AutopilotArticleTextSource | null;
  fetchArticleText: (articleUrl: string) => Promise<AutopilotArticleTextSource>;
  isPermanentSourceError: (message: string) => boolean;
  onCandidateSelected?: (selection: AutopilotCandidateSelection<TArticle, TViralityScore>) => void | Promise<void>;
  onPermanentSourceFailure?: (article: TArticle, error: string) => void | Promise<void>;
  onFailure?: (error: unknown) => void | Promise<void>;
}

/**
 * Select and fetch a usable Bankier article before any storyboard or render job is created.
 * Permanent source denials are terminal for that URL and consume one bounded candidate attempt.
 * Transient failures bubble immediately so the caller can persist the normal retry cooldown.
 */
export async function selectAccessibleAutopilotArticle<
  TArticle extends AutopilotArticleCandidate,
  TViralityScore
>(
  options: SelectAccessibleAutopilotArticleOptions<TArticle, TViralityScore>
): Promise<AccessibleAutopilotArticle<TArticle, TViralityScore>> {
  const { articles } = options;
  const maxSourceAttempts = Math.min(
    articles.length,
    Math.max(1, Math.min(3, Math.trunc(options.maxSourceAttempts ?? 3)))
  );
  let lastSourceError: unknown;

  try {
    if (articles.length === 0) {
      throw new Error('Brak artykułów z portalu Bankier.pl do przetworzenia.');
    }

    for (let sourceAttempt = 0; sourceAttempt < maxSourceAttempts; sourceAttempt += 1) {
      const eligibleArticles = articles.filter((article) => {
        const articleUrl = String(article.link || article.url || '').trim();
        return articleUrl.length > 0 && !options.isBlocked(articleUrl);
      });
      if (eligibleArticles.length === 0) break;

      const selection = await options.selectCandidate(eligibleArticles);
      await options.onCandidateSelected?.(selection);

      const rssArticleSource = options.extractRssArticleText(String(selection.selectedArticle.articleText || ''));
      try {
        const articleSource = rssArticleSource || await options.fetchArticleText(
          String(selection.selectedArticle.link || selection.selectedArticle.url || '')
        );
        return {
          candidate: selection.selectedArticle,
          viralityScore: selection.viralityScore,
          selectionSource: selection.selectionSource,
          articleSource
        };
      } catch (sourceError) {
        const sourceMessage = sourceError instanceof Error ? sourceError.message : String(sourceError);
        if (!options.isPermanentSourceError(sourceMessage)) throw sourceError;
        lastSourceError = sourceError;
        await options.onPermanentSourceFailure?.(selection.selectedArticle, sourceMessage);
      }
    }

    const detail = lastSourceError instanceof Error ? lastSourceError.message : String(lastSourceError || '');
    throw new Error(detail
      ? 'Nie udało się pobrać treści żadnego z maksymalnie ' + maxSourceAttempts + ' wybranych artykułów. Ostatni błąd: ' + detail
      : 'Brak dostępnych artykułów Bankier.pl po odfiltrowaniu źródeł trwale niedostępnych.');
  } catch (error) {
    await options.onFailure?.(error);
    throw error;
  }
}
