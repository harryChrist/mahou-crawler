const cheerio = require('cheerio');
const NovelFullClassic = require('@/template/NovelFullClassic');

const { cleanText } = NovelFullClassic.helpers;

// Catálogo do sitemap fica em memória por 6h (são ~10 requests pra montar; a rota /search ainda
// tem o cache próprio de 30 min por termo em cima disso).
const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const SEARCH_LIMIT = 60;

// novelfull.net — fork do novelfull.com com tema novo ("fwn": .m-info/.m-imgtxt/#idData/.li-row).
// Mesmo banco de origem (os ids de obras antigas batem: Renegade Immortal = 149 nos dois), mas o
// catálogo novo é outro e o HTML é outro. Diferenças tratadas aqui:
//  - robots.txt do .net PROÍBE /search e /ajax- (inclui /ajax-chapter-list e /ajax-chapter-option),
//    então a lista de capítulos vem só da paginação (?page=N, 40 por página, conferida contra
//    data-total-chapters) e a busca usa o sitemap (permitido e anunciado no robots.txt).
//  - Capítulos com livro vêm como "Book N - Chapter M – ..." -> volumes reais (ver template).
//  - Capa: og:image (221x324) é a maior; a da página é 207x270 e a da listagem 100x136.
// Estudo e decisões: docs/providers/novelfull.md.
class NovelFullNetProvider extends NovelFullClassic {
    constructor() {
        super('novelfullnet', 'https://novelfull.net', {
            concurrency: 2,
            minIntervalMs: 400,
            chaptersPerPage: 40,
            latestPages: 1,
        });
        // Busca HTML do site (/search?keyword=) fica DESLIGADA por respeito ao robots.txt. Se o dono
        // decidir ligar, o parser de listagem abaixo é o mesmo das páginas de listagem (não testado
        // na página de busca em si, justamente porque o robots proíbe acessá-la).
        this.useSiteSearch = false;
        this.catalog = null;
        this.catalogPromise = null;
    }

    // ----------------------------------------------------------------- Listagens (tema fwn)
    parseNovelList($) {
        const results = [];
        const seen = new Set();
        $('.li-row .li, .ul-list1 .li').each((_, el) => {
            const $el = $(el);
            const link = $el.find('h3.tit a').first();
            const href = link.attr('href');
            const url = this.absolute(href);
            if (!href || seen.has(url)) return;
            seen.add(url);
            const chapterLink = $el.find('a.chapter').first();
            const chapterHref = chapterLink.attr('href') || '';
            const chapterNumber = /\/chapter-(\d+)(?:[-.]|$)/.exec(chapterHref);
            // Selo "Full" (completed-novel: a.chapter .s2; home/sidebar: .s3).
            const isFull = $el.find('.s2, .s3').filter((__, s) => /^full$/i.test(cleanText($(s).text()))).length > 0;
            results.push({
                url,
                title: cleanText(link.attr('title') || link.text()),
                imageUrl: this.absolute($el.find('.pic img').attr('data-src') || $el.find('.pic img').attr('src')),
                // A listagem só mostra "621 Chapters"; o número do último capítulo sai da URL dele.
                chapter: chapterNumber ? `Chapter ${chapterNumber[1]}` : (cleanText(chapterLink.text()) || null),
                ...(isFull ? { status: 'Completed' } : {}),
            });
        });
        return results;
    }

    lastPageFromPagination($) {
        let last = 1;
        $('nav.pages a[href], .fwn-arch-pages a[href], ul.pagination a[href]').each((_, a) => {
            const match = /[?&]page=(\d+)/.exec($(a).attr('href'));
            if (match) last = Math.max(last, Number(match[1]));
        });
        return last;
    }

    // ----------------------------------------------------------------- Busca (sitemap)
    async searchNovel(query) {
        const q = cleanText(query);
        if (!q) return this.fetchListing('/latest-release-novel', this.latestPages);
        if (this.useSiteSearch) return super.searchNovel(q);
        return this.searchCatalog(q);
    }

    async searchCatalog(query) {
        const catalog = await this.loadCatalog();
        const tokens = query.toLowerCase().replace(/['’]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
        if (tokens.length === 0) return [];
        const phrase = tokens.join(' ');
        return catalog
            .filter(item => tokens.every(token => item.compact.includes(token)))
            .map(item => {
                const words = item.spaced.split(' ');
                let score = 3;
                if (item.spaced === phrase) score = 0;
                else if (item.spaced.startsWith(phrase)) score = 1;
                else if (tokens.every(token => words.includes(token))) score = 2;
                return { item, score };
            })
            .sort((a, b) => a.score - b.score || a.item.slug.length - b.item.slug.length || a.item.slug.localeCompare(b.item.slug))
            .slice(0, SEARCH_LIMIT)
            .map(({ item }) => ({
                url: item.url,
                title: item.title,
                imageUrl: null,
                chapter: null,
                titleFromSlug: true,
            }));
    }

    titleFromSlug(slug) {
        return slug
            .replace(/-s-/g, "'s-")
            .replace(/-s$/, "'s")
            .split('-')
            .filter(Boolean)
            .map(word => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' ');
    }

    async loadCatalog() {
        if (this.catalog && Date.now() - this.catalog.at < CATALOG_TTL_MS) return this.catalog.items;
        if (!this.catalogPromise) {
            this.catalogPromise = this.buildCatalog()
                .then(items => { this.catalog = { at: Date.now(), items }; return items; })
                .finally(() => { this.catalogPromise = null; });
        }
        return this.catalogPromise;
    }

    async buildCatalog() {
        const index = cheerio.load(await this.fetchText(`${this.baseUrl}/sitemap.xml`), { xmlMode: true });
        const sitemaps = index('sitemap > loc').map((_, el) => cleanText(index(el).text())).get()
            .filter(url => { try { return new URL(url).hostname.replace(/^www\./, '') === this.host; } catch { return false; } });
        const files = await Promise.all(sitemaps.map(url => this.fetchText(url)));
        return this.parseSitemapUrls(files);
    }

    parseSitemapUrls(xmlFiles) {
        const items = [];
        const seen = new Set();
        for (const xml of xmlFiles) {
            const $ = cheerio.load(xml, { xmlMode: true });
            $('url > loc').each((_, el) => {
                let path;
                try { path = new URL(cleanText($(el).text())).pathname; } catch { return; }
                const match = /^\/([a-z0-9-]+)\.html$/i.exec(path);
                if (!match || seen.has(match[1])) return;
                seen.add(match[1]);
                const slug = match[1].toLowerCase();
                items.push({
                    slug,
                    url: `${this.baseUrl}/${match[1]}.html`,
                    title: this.titleFromSlug(slug),
                    compact: slug.replace(/-/g, ''),
                    spaced: slug.replace(/-/g, ' '),
                });
            });
        }
        return items;
    }

    // ----------------------------------------------------------------- Página da obra (tema fwn)
    parseNovelPage($, url) {
        const items = {};
        $('.m-imgtxt .txt .item').each((_, el) => {
            const icon = ($(el).find('.glyphicon').first().attr('class') || '').replace(/.*glyphicon-/, '');
            if (!icon || items[icon]) return;
            const right = $(el).find('.right').first();
            const links = right.find('a').map((__, a) => cleanText($(a).text())).get().filter(Boolean);
            items[icon] = links.length ? links : cleanText(right.text()).split(',').map(cleanText).filter(Boolean);
        });
        const list = $('#list-chapter');
        const rating = /([\d.]+)\s*\/\s*5/.exec(cleanText($('.vote-summary').first().text()));
        const totalChapters = Number(list.attr('data-total-chapters'));

        return {
            title: cleanText($('.m-desc h1.tit').first().text() || $('.m-info .g-tit h3.tit').first().text()),
            // og:image é a maior variante disponível (221x324); img da página é 207x270.
            coverUrl: this.absolute($('meta[property="og:image"]').attr('content') || $('.m-imgtxt .pic img').attr('src')),
            authors: items.user || [],
            altNames: [],
            genres: items['th-list'] || [],
            source: null,
            status: this.normalizeStatus((items.time || [])[0]),
            rating: rating ? Number(rating[1]) : null,
            synopsis: this.synopsisFrom($, $('#novel-summary-inner').first()),
            novelId: list.attr('data-novel-id') || $('#truyen-id').attr('value') || null,
            lastPage: Number(list.attr('data-total-page')) || Number($('#total-page').attr('value')) || 1,
            totalChapters: Number.isFinite(totalChapters) ? totalChapters : null,
            url,
        };
    }

    // ----------------------------------------------------------------- Lista de capítulos (tema fwn)
    parseChapterListPage($) {
        return $('#idData li a').map((_, a) => ({
            title: cleanText($(a).attr('title') || $(a).text()),
            url: this.absolute($(a).attr('href')),
        })).get().filter(entry => entry.url);
    }

    // Só paginação (o AJAX existe mas o robots.txt proíbe /ajax-). 40 por página; a página 1 já
    // veio junto com a página da obra. Contagem conferida contra data-total-chapters.
    async fetchChapterEntries($, novelUrl, info) {
        const firstPage = this.parseChapterListPage($);
        const entries = await this.fetchPaginatedEntries(novelUrl, firstPage, info.lastPage);
        const notes = [];
        if (info.totalChapters !== null && entries.length !== info.totalChapters) {
            notes.push(`paginação trouxe ${entries.length} capítulos, a página da obra diz ${info.totalChapters}`);
        }
        return { entries, method: 'paginacao', notes };
    }

    // ----------------------------------------------------------------- Página do capítulo (tema fwn)
    chapterTitleFromPage($) {
        return cleanText($('.chapter-heading-text').first().text() || $('h1.chapter').first().text() || $('.chapter-title').first().text());
    }
}

module.exports = new NovelFullNetProvider();
