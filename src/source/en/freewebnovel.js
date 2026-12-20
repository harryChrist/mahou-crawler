const { execFile } = require('child_process');
const cheerio = require('cheerio');
const BaseProvider = require('@/template/BaseProvider');

// FreeWebNovel (freewebnovel.com) — agregador de novels traduzidas (EN), tema próprio atrás do
// Cloudflare. Só tem novel (não há manga/manhwa no catálogo). Estudo, rotas e decisões:
// docs/providers/freewebnovel.md.
//
// Caminhos usados (todos públicos, sem login; robots.txt libera tudo):
//  - Obra: GET /novel/<slug> (ficha em .m-imgtxt .item, sinopse em .m-desc, JSON-LD Book;
//    #indexListPage traz data-article-id/data-total-page/data-total-chapters).
//  - Lista de capítulos: GET /novel/<slug>?ajax=chapters&page=N&pageSize=200 com
//    X-Requested-With: XMLHttpRequest (o próprio indexlist.js do site faz isso) -> JSON
//    {code:200, html:'<li><a ...>', page, pageSize, totalPage, totalChapters}. O site corta
//    pageSize em 200. Reserva: GET /novel/<slug>?page=N (#idData, 40 por página).
//  - Capítulo: GET /novel/<slug>/chapter-N (texto em #article, já no HTML).
//  - Busca: GET /search?keyword=... (o formulário faz POST e o servidor redireciona 303 pra
//    esta mesma URL). O site grava o cookie ss_search_delay (Max-Age=3): uma busca a cada ~3 s.
//  - Lançamentos: GET /sort/latest-release (20 obras por página, .li-row).
//
// TRANSPORTE: curl do sistema. O Cloudflare do site devolve 403 "Just a moment..." (cf-mitigated:
// challenge) pras páginas quando o cliente é o TLS do Node (axios), mas deixa passar o curl —
// testado em 2026-12-20 (mesmo caso do NovelFull, ver src/template/NovelFullClassic.js). As capas
// (/files/article/image/...) passam pelo axios normalmente, então /api/image funciona.

const BASE_URL = 'https://freewebnovel.com';
const HOST_RE = /^(?:www\.)?freewebnovel\.com$/i;

const HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
};

const REQUEST_TIMEOUT_MS = 20000;
const MIN_INTERVAL_MS = 1000;         // intervalo mínimo entre o início de dois requests
const SEARCH_INTERVAL_MS = 3500;      // cookie ss_search_delay do site = 3 s
const CHAPTER_PAGE_SIZE = 200;        // teto do ?ajax=chapters (pedir mais devolve 200)
const CHAPTER_MAX_PAGES = 100;        // 20.000 capítulos; teto de segurança
const MAX_RETRIES = 4;
const MAX_RETRY_WAIT_MS = 60000;

// Desafio do Cloudflare (não tentamos resolver — paramos e avisamos).
const CF_CHALLENGE_RE = /<title>\s*Just a moment\.\.\.\s*<\/title>|cf-chl-|challenge-platform\/h\//i;

// ------------------------------------------------------------------ Limpeza do texto
// Padrões achados amostrando 24 capítulos de 10 novels (ver docs). Todos são aplicados por
// PARÁGRAFO inteiro e com teto de tamanho, pra nunca derrubar parágrafo de história.

// Cabeçalho repetido no topo: "Chapter 1: Hellhound (1)", "Chapter 1862: Chapter 1857: X".
const HEADING_RE = /^(?:chapter|chap\.?|ch\.|episode|ep\.)\s*\d+(?:[.,]\d+)*(?:\s*[:：\-–—.|=]\s*.{0,150}|\s+[^.!?"“”]{1,100}|\s*)$/i;
const PROLOGUE_HEADING_RE = /^(?:prologue|epilogue)(?:\s*[:：\-–—.|]\s*.{0,120}|\s*)$/i;
// Crédito de tradução/edição no topo ou no fim.
const CREDIT_RE = /^(?:translator|translated by|translation by|editor|edited by|proofreader|proofread by|raw provider)s?\s*[:：\-–]\s*\S/i;
const CREDIT_ABBR_RE = /^(?:(?:TL|ED|PR|TLC|QC|T\/L|E\/D)\s*[:：]\s*[^|/,]{1,40}?\s*(?:[|/,]\s*|$))+$/;
// Cerca de bloco de código vazada do markdown de origem: "```" (rebirth-in-famine cap. 1).
const CODE_FENCE_RE = /^`{3,}[\w-]*$/;
// Marca d'água/propaganda. A clássica do FWN ("Visit freewebnovel.com for the best novel reading
// experience", "The source of this content is freewebnovel") NÃO apareceu nas amostras de hoje,
// mas é o tipo de linha que o site já injetou. Só derruba parágrafo curto (<= 300 chars). O nome
// só conta junto ("freewebnovel"), soletrado ("f r e e w e b n o v e l") ou com ".com": "a free
// web novel" solto pode ser prosa.
const PROMO_RE = /(?:freewebnovel|f\W+r\W+e\W+e\W+w\W+e\W+b\W+n\W+o\W+v\W+e\W+l|free\W*web\W*novel\W*(?:\.|dot)\W*com|patreon\.com|ko-?fi\.com|discord\.gg|discord\.com\/invite|paypal\.me|buymeacoffee\.com|read (?:the )?(?:latest|advanced?|more|next|new) chapters? (?:at|on)|for the best (?:novel )?reading experience|support (?:us|me|the translators?) on (?:patreon|ko-?fi)|join (?:our|the) discord|(?:this|the) (?:chapter|content) (?:is|was) (?:upload(?:ed)?|update[d]?|taken|stolen) (?:first )?(?:at|from|on|by))/i;
const URL_ONLY_RE = /^(?:https?:\/\/|www\.)\S+$/i;
// Recado do autor pedindo favorito/voto (novels chinesas): "New book "X" seeking favorites!".
// Só no começo/fim do capítulo e em parágrafo curto (<= 200 chars). "votes" fica de fora de
// propósito: "seeking votes" aparece em história (eleição, conselho).
const AUTHOR_PROMO_RE = /^(?:new book\b.{0,160}\b(?:seeking|asking for|begging for|please)\b|.{0,160}\b(?:seeking|asking for|begging for|requesting)\s+(?:your\s+)?(?:favou?rites|collections|monthly tickets?|recommendation tickets?|power stones?)\b)/i;

// Tags inline preservadas dentro do <p>; o resto é desembrulhado (fica só o texto).
const INLINE_KEEP = new Set(['em', 'i', 'strong', 'b', 'u', 's', 'sup', 'sub', 'br']);
const BLOCK_TAGS = new Set(['p', 'div', 'section', 'article', 'main', 'blockquote', 'center', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'figure', 'table', 'tbody', 'tr', 'td']);
const JUNK_SELECTOR = [
    'script', 'style', 'noscript', 'iframe', 'ins', 'form', 'button', 'input', 'select', 'textarea',
    'svg', 'canvas', 'video', 'audio', 'object', 'embed', 'template', 'link', 'meta', 'nav', 'footer',
    '.reader-ad-skip', '[class*="reader-ad"]', '[id^="bg-ssp"]', '[id^="div-gpt-ad"]', '.adsbygoogle',
    '.ads', '.ad', '.advertisement', '.share',
].join(',');

// Pedido de voto/assinatura no fim do título (novels chinesas): "【First Subscription Request!!!】".
const TITLE_BEGGING_RE = /\s*[【\[][^】\]]*(?:subscri|monthly ticket|recommendation ticket|vote|begging|seeking|request)[^】\]]*[】\]]/gi;

const INVISIBLE_CHARS = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const cleanText = (value) => String(value ?? '').replace(INVISIBLE_CHARS, '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();

// ------------------------------------------------------------------ Transporte curl
// execFile com array de argumentos: sem shell, e a URL é sempre https://freewebnovel.com/...
// (montada a partir de normalizeUrl), nunca começa com "-". --proto/--proto-redir: só https,
// inclusive em redirect (nada de file://, ftp:// etc.).
// stdout com -D - : blocos de cabeçalho (um por redirect), corpo e por fim "\n<status>" do -w.
function parseCurlOutput(stdout) {
    let rest = String(stdout || '');
    const cut = rest.lastIndexOf('\n');
    const status = Number(rest.slice(cut + 1)) || 0;
    rest = cut === -1 ? '' : rest.slice(0, cut);
    let headerBlock = '';
    while (/^HTTP\/[\d.]+ \d{3}/.test(rest)) {
        const end = rest.search(/\r?\n\r?\n/);
        if (end === -1) { headerBlock = rest; rest = ''; break; }
        headerBlock = rest.slice(0, end);
        rest = rest.slice(end).replace(/^\r?\n\r?\n/, '');
    }
    const headers = {};
    headerBlock.split(/\r?\n/).slice(1).forEach(line => {
        const i = line.indexOf(':');
        if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    });
    return { status, headers, data: rest };
}

function curlGet(url, { headers = {}, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    const args = ['-sS', '-L', '--max-redirs', '5', '--proto', '=https', '--proto-redir', '=https', '--compressed',
        '--max-time', String(Math.ceil(timeoutMs / 1000)), '-D', '-', '-w', '\n%{http_code}'];
    for (const [key, value] of Object.entries(headers)) args.push('-H', `${key}: ${value}`);
    args.push(url);
    return new Promise((resolve, reject) => {
        execFile('curl', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs + 5000 }, (error, stdout, stderr) => {
            if (error && error.code === 'ENOENT') {
                const missing = new Error('curl não encontrado no sistema (o FreeWebNovel bloqueia o TLS do Node)');
                missing.code = 'ENOCURL';
                return reject(missing);
            }
            if (error) {
                const message = String(stderr || '').split(/\r?\n/).filter(line => /^curl:/.test(line)).join(' ') || error.message;
                return reject(new Error(message));
            }
            resolve(parseCurlOutput(stdout));
        });
    });
}

class FreeWebNovelProvider extends BaseProvider {
    constructor() {
        super('freewebnovel', BASE_URL, 'novel');
        this.minIntervalMs = MIN_INTERVAL_MS;
        this.searchIntervalMs = SEARCH_INTERVAL_MS;
        this.nextSlot = 0;
        this.nextSearchSlot = 0;
        // Tamanho de página como propriedade só pra os testes offline usarem fixtures pequenas.
        this.chapterPageSize = CHAPTER_PAGE_SIZE;
    }

    // ------------------------------------------------------------------ HTTP
    // Espaça o INÍCIO dos requests (todas as rotas do provider dividem a mesma fila).
    async throttle() {
        const now = Date.now();
        const slot = Math.max(now, this.nextSlot);
        this.nextSlot = slot + this.minIntervalMs;
        if (slot > now) await sleep(slot - now);
    }

    async throttleSearch() {
        const now = Date.now();
        const slot = Math.max(now, this.nextSearchSlot);
        this.nextSearchSlot = slot + this.searchIntervalMs;
        if (slot > now) await sleep(slot - now);
    }

    // GET cru: { status, headers, data }, sem lançar por status. Os testes offline trocam isto.
    async httpGet(url, headers) {
        return curlGet(url, { headers, timeoutMs: REQUEST_TIMEOUT_MS });
    }

    // Nova tentativa com backoff só em rede/5xx, 429 respeitando Retry-After (limitado), e parada
    // imediata em 403/404/desafio do Cloudflare (não insistimos).
    async request(url, headers = {}) {
        const requestHeaders = { ...HEADERS, Referer: `${BASE_URL}/`, ...headers };
        for (let attempt = 1; ; attempt++) {
            await this.throttle();
            let response;
            try {
                response = await this.httpGet(url, requestHeaders);
            } catch (error) {
                if (error.code === 'ENOCURL') throw this.fatal(`FreeWebNovel: ${error.message}`);
                if (attempt >= MAX_RETRIES) {
                    throw this.fatal(`FreeWebNovel: falha de rede ao acessar ${url} após ${attempt} tentativas (${error.message})`);
                }
                await sleep(1000 * 2 ** (attempt - 1));
                continue;
            }
            const status = Number(response.status) || 0;
            const body = typeof response.data === 'string' ? response.data : String(response.data ?? '');
            const responseHeaders = response.headers || {};
            if (responseHeaders['cf-mitigated'] === 'challenge' || ((status === 403 || status === 503) && CF_CHALLENGE_RE.test(body.slice(0, 5000)))) {
                throw this.fatal(`FreeWebNovel: desafio do Cloudflare em ${url} — requisição abortada`);
            }
            if (status >= 200 && status < 300) return body;
            if (status === 403) throw this.fatal(`FreeWebNovel: acesso bloqueado (HTTP 403) em ${url}`);
            if (status === 404) throw this.fatal(`FreeWebNovel: página não encontrada (404): ${url}`);
            if (status === 429) {
                if (attempt >= MAX_RETRIES) throw this.fatal(`FreeWebNovel: limite de requisições (429) persistente em ${url}`);
                const retryAfter = Number(responseHeaders['retry-after']);
                const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 5000 * attempt;
                await sleep(Math.min(wait, MAX_RETRY_WAIT_MS));
                continue;
            }
            if (status && status < 500) throw this.fatal(`FreeWebNovel: HTTP ${status} em ${url}`);
            if (attempt >= MAX_RETRIES) {
                throw this.fatal(`FreeWebNovel: falha ao acessar ${url} após ${attempt} tentativas (HTTP ${status || '?'})`);
            }
            await sleep(1000 * 2 ** (attempt - 1));
        }
    }

    fatal(message) {
        const error = new Error(message);
        error.fwnFatal = true;
        return error;
    }

    async getHtml(url, referer) {
        return this.request(url, referer ? { Referer: referer } : {});
    }

    async getJson(url, referer) {
        const body = await this.request(url, {
            Accept: 'application/json, text/javascript, */*; q=0.01',
            'X-Requested-With': 'XMLHttpRequest',
            ...(referer ? { Referer: referer } : {}),
        });
        try {
            return JSON.parse(body);
        } catch {
            throw new Error(`FreeWebNovel: resposta não é JSON em ${url}`);
        }
    }

    // ------------------------------------------------------------------ URLs
    // Aceita com/sem www, http/https, sem esquema, caminho relativo, query string, #hash e barra
    // final; devolve sempre https://freewebnovel.com<caminho> SEM barra final (como o site usa).
    normalizeUrl(input) {
        let raw = String(input ?? '').trim();
        if (!raw) throw new Error('FreeWebNovel: URL vazia');
        if (raw.startsWith('//')) raw = `https:${raw}`;
        else if (raw.startsWith('/')) raw = `${BASE_URL}${raw}`;
        else if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
        let parsed;
        try {
            parsed = new URL(raw);
        } catch {
            throw new Error(`FreeWebNovel: URL inválida "${input}"`);
        }
        if (!HOST_RE.test(parsed.hostname)) throw new Error(`FreeWebNovel: URL não é do freewebnovel.com: "${input}"`);
        let path = parsed.pathname.replace(/\/{2,}/g, '/');
        if (path.length > 1) path = path.replace(/\/+$/, '');
        return `${BASE_URL}${path}`;
    }

    // URL da obra a partir de /novel/<slug> ou de um capítulo /novel/<slug>/chapter-N.
    seriesUrlFrom(input) {
        const url = this.normalizeUrl(input);
        const match = /^https:\/\/freewebnovel\.com\/novel\/([^/]+)(?:\/|$)/.exec(url);
        if (!match) throw new Error(`FreeWebNovel: URL de obra inválida "${input}" (esperado /novel/<slug>)`);
        return `${BASE_URL}/novel/${match[1]}`;
    }

    chapterUrlFrom(input) {
        const url = this.normalizeUrl(input);
        if (!/^https:\/\/freewebnovel\.com\/novel\/[^/]+\/[^/]+$/.test(url)) {
            throw new Error(`FreeWebNovel: URL de capítulo inválida "${input}" (esperado /novel/<slug>/chapter-N)`);
        }
        return url;
    }

    absoluteUrl(src) {
        if (!src) return null;
        try {
            const url = new URL(String(src).trim(), BASE_URL);
            return /^https?:$/.test(url.protocol) ? url.href : null;
        } catch {
            return null;
        }
    }

    // Número do capítulo pela URL: /novel/<slug>/chapter-493 -> 493.
    chapterNumberFromUrl(url) {
        const match = /\/chapter-(\d+)$/i.exec(String(url || ''));
        return match ? Number(match[1]) : NaN;
    }

    parseJsonLd($) {
        const objects = [];
        $('script[type="application/ld+json"]').each((_, el) => {
            try {
                const parsed = JSON.parse($(el).contents().text());
                (Array.isArray(parsed) ? parsed : [parsed]).forEach(obj => {
                    if (obj && Array.isArray(obj['@graph'])) objects.push(...obj['@graph']);
                    else if (obj) objects.push(obj);
                });
            } catch {
                // JSON-LD quebrado não derruba a página; a ficha HTML é a fonte principal.
            }
        });
        return objects;
    }

    // ------------------------------------------------------------------ Página da obra
    parseNovelPage(html, pageUrl) {
        const $ = cheerio.load(html);
        const ld = this.parseJsonLd($).find(obj => obj && obj['@type'] === 'Book') || {};

        // Ficha: cada .item tem um <span title="Rótulo"> e o valor em .right.
        const fields = {};
        $('.m-imgtxt .txt .item').each((_, el) => {
            const item = $(el);
            const label = cleanText(item.children('span[title]').first().attr('title')).toLowerCase();
            if (label) fields[label] = item.find('.right').first();
        });
        const fieldText = (label) => (fields[label] ? cleanText(fields[label].text()) : '');
        const fieldLinks = (label) => (fields[label] ? fields[label].find('a').map((_, a) => cleanText($(a).text())).get().filter(Boolean) : []);

        const title = cleanText($('h1.tit').first().text())
            || cleanText(ld.name)
            || cleanText(String($('meta[property="og:title"]').attr('content') || '').replace(/\s*(?:Novel)?\s*\|\s*Free Web Novel\s*$/i, ''));

        // Nomes alternativos: uma linha só, separados por vírgula.
        const altTitles = fieldText('alternative names').split(/\s*,\s*/).map(cleanText)
            .filter(name => name && !/^(?:n\/?a|none|updating)$/i.test(name));
        const titles = [...new Set([title, ...altTitles].filter(Boolean))];

        const notPlaceholder = (name) => name && !/^(?:n\/?a|unknown|updating|anonymous)$/i.test(name);
        const ldAuthors = (Array.isArray(ld.author) ? ld.author : (ld.author ? [ld.author] : [])).map(a => cleanText(a?.name || a));
        const authorLinks = fieldLinks('author');
        const author = [...new Set((authorLinks.length ? authorLinks : (ldAuthors.length ? ldAuthors : fieldText('author').split(/\s*,\s*/))).map(cleanText).filter(notPlaceholder))];

        const genreLinks = fieldLinks('genre');
        const ldGenres = (Array.isArray(ld.genre) ? ld.genre : (ld.genre ? [ld.genre] : [])).map(cleanText);
        const genres = [...new Set((genreLinks.length ? genreLinks : ldGenres).filter(Boolean))];

        const paragraphs = $('.m-desc .txt .inner p').map((_, el) => cleanText($(el).text())).get().filter(Boolean);
        const synopsis = (paragraphs.length ? paragraphs.join('\n\n') : cleanText($('.m-desc .txt .inner').first().text()))
            || cleanText(ld.description)
            || cleanText($('meta[property="og:description"]').attr('content'));

        // "Original Language": "Korean Novel" -> "Korean" (só informativo na ficha do Curador).
        const language = fieldText('original language');
        const nationality = language.replace(/\s+novels?$/i, '').trim() || null;

        // Capa: og:image é o .jpg original (/files/article/image/<a>/<id>/<id>s.jpg).
        const cover = $('meta[property="og:image"]').attr('content')
            || $('.m-imgtxt .pic img').first().attr('src')
            || (typeof ld.image === 'string' ? ld.image : ld.image?.url)
            || null;

        const listBox = $('#indexListPage');
        const numberAttr = (name) => {
            const value = Number(listBox.attr(name));
            return Number.isFinite(value) && value > 0 ? value : null;
        };
        const articleId = /^\d+$/.test(String(listBox.attr('data-article-id') || '')) ? listBox.attr('data-article-id') : null;

        return {
            url: pageUrl,
            articleId,
            title,
            titles,
            author,
            genres,
            synopsis,
            status: fieldText('status') || null,
            source: fieldText('source') || null,
            language: language || null,
            nationality,
            coverUrl: this.absoluteUrl(cover),
            declaredChapters: numberAttr('data-total-chapters'),
            listPageSize: numberAttr('data-page-size'),
            listTotalPages: numberAttr('data-total-page'),
            // 1ª página da lista (40) já vem no HTML: serve de reserva se o ?ajax falhar.
            firstPageItems: this.parseChapterAnchors($, $('#idData')),
        };
    }

    // <li><a href="/novel/<slug>/chapter-N" title="Chapter N: Nome">...</a></li>
    parseChapterAnchors($, scope) {
        return scope.find('li a[href]').map((_, el) => {
            const a = $(el);
            return { href: a.attr('href'), title: a.attr('title') || a.text() };
        }).get();
    }

    // ------------------------------------------------------------------ Lista de capítulos
    // Caminho principal: JSON do ?ajax=chapters (200 por página). Se ele falhar por qualquer
    // motivo que não seja bloqueio/404, cai pras páginas HTML ?page=N (40 por página).
    async fetchChapterItems(seriesUrl, info) {
        try {
            return await this.fetchChapterItemsAjax(seriesUrl);
        } catch (error) {
            if (error.fwnFatal) throw error;
            console.warn(`FreeWebNovel: lista via ?ajax falhou (${error.message}); usando as páginas HTML`);
            return this.fetchChapterItemsHtml(seriesUrl, info);
        }
    }

    async fetchChapterItemsAjax(seriesUrl) {
        const items = [];
        let totalPage = 1;
        let totalChapters = null;
        for (let page = 1; page <= totalPage && page <= CHAPTER_MAX_PAGES; page++) {
            const data = await this.getJson(`${seriesUrl}?ajax=chapters&page=${page}&pageSize=${this.chapterPageSize}`, seriesUrl);
            if (!data || Number(data.code) !== 200 || typeof data.html !== 'string') {
                throw new Error(`resposta inesperada da lista de capítulos (página ${page})`);
            }
            const $ = cheerio.load(`<ul id="fwn-list">${data.html}</ul>`, null, false);
            const pageItems = this.parseChapterAnchors($, $('#fwn-list'));
            if (!pageItems.length) {
                if (page === 1) throw new Error('lista de capítulos vazia na página 1');
                break;
            }
            items.push(...pageItems);
            if (page === 1) {
                totalPage = Math.max(1, Number(data.totalPage) || 1);
                totalChapters = Number(data.totalChapters) || null;
            }
        }
        return { items, total: totalChapters, via: 'ajax' };
    }

    async fetchChapterItemsHtml(seriesUrl, info) {
        const items = [...(info.firstPageItems || [])];
        const totalPages = Math.min(info.listTotalPages || 1, CHAPTER_MAX_PAGES * 5);
        for (let page = 2; page <= totalPages; page++) {
            const html = await this.getHtml(`${seriesUrl}?page=${page}`, seriesUrl);
            const $ = cheerio.load(html);
            const pageItems = this.parseChapterAnchors($, $('#idData'));
            if (!pageItems.length) break;
            items.push(...pageItems);
        }
        return { items, total: info.declaredChapters, via: 'html' };
    }

    // Nome do capítulo sem o prefixo "Chapter N:" (o pipeline usa `capitulo` + index).
    //  - prefixo com a palavra Chapter/Ch. sai sempre ("Chapter 1862: Chapter 1857: X" -> "X"),
    //  - "N: X" / "Episode N: X" só sai quando N == índice,
    //  - "Chapter 1 - 1 Lucky" (número repetido logo depois do prefixo) -> "Lucky",
    //  - título que é só "Chapter N" vira "Chapter <index>"; sufixos como "[END]" ficam.
    cleanChapterName(rawTitle, index) {
        let title = cleanText(rawTitle).replace(TITLE_BEGGING_RE, '').trim();
        if (!title || /^n\/?a$/i.test(title)) return `Chapter ${index}`;
        const doubled = /^(?:chapter|chap\.?|ch\.?)\s*(\d+)\s*[:：\-–—.|]\s*(\d+)\s+(?=\S)/i.exec(title);
        if (doubled && doubled[1] === doubled[2] && Number(doubled[1]) === index) title = title.slice(doubled[0].length);
        for (let pass = 0; pass < 3; pass++) {
            const next = this.stripChapterPrefix(title, index);
            if (next === title) break;
            title = next;
        }
        return title;
    }

    // Número solto (sem Chapter/Episode) só conta como prefixo com separador: "1: X", "1. X",
    // "80 – X"; "5 Years Later" no índice 5 fica intacto.
    stripChapterPrefix(title, index) {
        const match = /^(?:(chapter|chap\.?|ch\.?|episode|ep\.?)\s*)?(\d+(?:\.\d+)?)(?=$|[\s:：\-–—.|=])\s*([:：\-–—.|=])?\s*/i.exec(title);
        if (!match) return title;
        const word = (match[1] || '').toLowerCase();
        const number = Number.parseFloat(match[2]);
        const isChapterWord = word.startsWith('ch');
        if (!word && !match[3] && match[0].length < title.length) return title;
        if (number !== index && !isChapterWord) return title;
        const rest = title.slice(match[0].length).replace(/^[\s:：\-–—.|=]+/, '').trim();
        if (rest) return rest;
        return number === index || isChapterWord ? `Chapter ${index}` : title.replace(/[\s:：\-–—.|=]+$/, '');
    }

    // Lista final. index = número da URL (chapter-N), que é estável entre coletas; ordem = index
    // crescente; buracos ficam buracos; mesmo número duas vezes -> fica o primeiro, o resto vai
    // pra `skipped`; URL fora do padrão chapter-N também vai pra `skipped` (nunca inventamos número).
    buildChapterList(items) {
        const byIndex = new Map();
        const seenUrls = new Set();
        const skipped = [];
        for (const item of items || []) {
            if (!item || !item.href) continue;
            let url;
            try {
                url = this.chapterUrlFrom(item.href);
            } catch {
                skipped.push({ url: String(item.href), motivo: 'url fora do padrão do site' });
                continue;
            }
            if (seenUrls.has(url)) continue;
            seenUrls.add(url);
            const index = this.chapterNumberFromUrl(url);
            if (!Number.isFinite(index)) {
                skipped.push({ url, motivo: 'sem número de capítulo na URL' });
                continue;
            }
            const current = byIndex.get(index);
            if (current) {
                skipped.push({ url, motivo: `número ${index} repetido (mantido ${current.url})` });
                continue;
            }
            byIndex.set(index, { index, url, rawTitle: item.title });
        }
        const chapters = [...byIndex.values()]
            .sort((a, b) => a.index - b.index)
            .map(entry => ({
                capitulo: `Chapter ${entry.index}`,
                name: this.cleanChapterName(entry.rawTitle, entry.index),
                url: entry.url,
                index: entry.index,
                volume: null,
            }));
        return { chapters, skipped };
    }

    // ------------------------------------------------------------------ Rotas
    // Busca vazia = primeira página dos lançamentos (o site não tem "catálogo inteiro" barato).
    async searchNovel(query) {
        try {
            const q = String(query ?? '').trim();
            if (!q) return this.parseListing(await this.getHtml(`${BASE_URL}/sort/latest-release`));
            await this.throttleSearch();
            const html = await this.getHtml(`${BASE_URL}/search?keyword=${encodeURIComponent(q)}`);
            return this.parseListing(html, { allowEmpty: true });
        } catch (error) {
            console.error('FreeWebNovel: erro na busca:', error.message);
            throw error;
        }
    }

    // Cartões .li-row da busca e dos lançamentos (mesmo formato).
    parseListing(html, { allowEmpty = false } = {}) {
        const $ = cheerio.load(html);
        const rows = $('.li-row');
        if (!rows.length && !allowEmpty) throw new Error('FreeWebNovel: nenhuma obra (.li-row) na listagem — layout mudou?');
        const results = [];
        const seen = new Set();
        rows.each((_, el) => {
            const row = $(el);
            const link = row.find('h3.tit a[href]').first();
            let url;
            try {
                url = this.seriesUrlFrom(link.attr('href'));
            } catch {
                return;
            }
            if (seen.has(url)) return;
            seen.add(url);
            const img = row.find('.pic img').first();
            const chapterLink = row.find('a.chapter').first();
            const chapterNumber = this.chapterNumberFromUrl(chapterLink.attr('href'));
            const countText = /(\d+)\s*Chapters?/i.exec(cleanText(chapterLink.find('.s1').text() || chapterLink.text()));
            const isFull = /^full$/i.test(cleanText(chapterLink.find('.s2').text()));
            results.push({
                url,
                title: cleanText(link.attr('title') || link.text() || img.attr('alt')),
                imageUrl: this.absoluteUrl(img.attr('src') || img.attr('data-src')),
                chapter: Number.isFinite(chapterNumber) ? `Chapter ${chapterNumber}` : (countText ? `Chapter ${countText[1]}` : null),
                // O cartão só marca "Full" quando completa; sem a marca não dá pra afirmar nada.
                status: isFull ? 'Completed' : null,
                language: cleanText(row.find('em.e1').first().text()) || null,
            });
        });
        return results;
    }

    async readNovelInfo(novelUrl) {
        try {
            const seriesUrl = this.seriesUrlFrom(novelUrl);
            const info = this.parseNovelPage(await this.getHtml(seriesUrl), seriesUrl);
            if (!info.title) throw new Error(`FreeWebNovel: título não encontrado em ${seriesUrl} (layout mudou?)`);
            const { items, total, via } = await this.fetchChapterItems(seriesUrl, info);
            const { chapters, skipped } = this.buildChapterList(items);
            return this.composeNovelInfo(info, chapters, skipped, total, via);
        } catch (error) {
            console.error('FreeWebNovel: erro ao ler a obra:', error.message);
            throw error;
        }
    }

    composeNovelInfo(info, chapters, skipped, siteTotal, via) {
        const volumes = [{
            name: 'Chapters',
            slug: this.slugifyString('Chapters'),
            chapters,
        }];
        return {
            title: info.title,
            coverUrl: info.coverUrl,
            author: info.author,
            titles: info.titles,
            genres: info.genres,
            synopsis: info.synopsis,
            status: info.status,
            chapters: chapters.length,
            volumes: volumes.length,
            data: volumes,
            // Extras (fora do contrato mvlempyr; o pipeline ignora, o create-serie mostra na ficha):
            nationality: info.nationality,
            originalLanguage: info.language,
            source: info.source,
            skippedChapters: skipped.length,
            skippedList: skipped,
            siteChapterTotal: siteTotal ?? null,              // totalChapters da lista (?ajax)
            siteDeclaredChapters: info.declaredChapters,      // data-total-chapters da página
            chapterListVia: via,                              // 'ajax' ou 'html' (reserva)
        };
    }

    async downloadChapterBody(url, processImage = false) {
        const chapterUrl = this.chapterUrlFrom(url);
        const html = await this.getHtml(chapterUrl, this.seriesUrlFrom(chapterUrl));
        let content = this.extractChapterContent(html, chapterUrl);
        if (processImage) {
            content = await this.processImagesInContent(content);
        }
        return { content: content.replace(/"/g, "'").replace(/\n/g, '') };
    }

    // Extrai e limpa o texto de #article. Lança erro (nunca devolve vazio) quando o bloco sumiu ou
    // ficou vazio depois da limpeza.
    extractChapterContent(html, chapterUrl = '') {
        const $ = cheerio.load(html);
        const article = $('#article').first();
        if (!article.length) throw new Error(`FreeWebNovel: conteúdo do capítulo não encontrado (#article) — ${chapterUrl}`);
        // O <h4> do topo é o título do capítulo ("Chapter 1: Hellhound (1)"), não é texto.
        const firstTag = article.children().first();
        if (firstTag.length && /^h[1-6]$/i.test(firstTag[0].name)) firstTag.remove();
        const { html: cleaned, paragraphs } = this.cleanChapterHtml(article.html() || '');
        if (!paragraphs.length) throw new Error(`FreeWebNovel: conteúdo do capítulo vazio — ${chapterUrl}`);
        return cleaned;
    }

    // Limpa o HTML de #article e devolve só <p> de história. Devolve também os textos dos
    // parágrafos (usados pelos testes e pela checagem de vazio).
    cleanChapterHtml(rawHtml) {
        const $ = cheerio.load(`<div id="fwn-root">${rawHtml}</div>`, null, false);
        const root = $('#fwn-root');
        root.find(JUNK_SELECTOR).remove();
        root.find('*').addBack().contents().filter((_, node) => node.type === 'comment').remove();

        const blocks = [];
        let buffer = [];
        const flush = () => {
            const htmlParts = buffer.join('').trim();
            if (htmlParts) blocks.push(htmlParts);
            buffer = [];
        };

        const inlineHtml = (node) => {
            if (node.type === 'text') return $.html(node);
            if (node.type !== 'tag') return '';
            const tag = node.name.toLowerCase();
            if (tag === 'img') {
                const src = this.absoluteUrl($(node).attr('src') || $(node).attr('data-src'));
                return src ? `<img src="${src}">` : '';
            }
            const inner = (node.children || []).map(inlineHtml).join('');
            if (!INLINE_KEEP.has(tag)) return inner;
            if (tag === 'br') return '<br>';
            return inner.trim() ? `<${tag}>${inner}</${tag}>` : inner;
        };

        const hasBlockChild = (node) => (node.children || []).some(child => child.type === 'tag' && BLOCK_TAGS.has(child.name.toLowerCase()));
        const SINGLE_BLOCK = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'pre', 'td']);

        const walk = (node) => {
            for (const child of node.children || []) {
                if (child.type === 'text') {
                    buffer.push($.html(child));
                    continue;
                }
                if (child.type !== 'tag') continue;
                const tag = child.name.toLowerCase();
                if (tag === 'br' || tag === 'hr') { flush(); continue; }
                if (BLOCK_TAGS.has(tag)) {
                    flush();
                    if (hasBlockChild(child) || !SINGLE_BLOCK.has(tag)) walk(child);
                    else buffer.push(inlineHtml(child));
                    flush();
                    continue;
                }
                buffer.push(inlineHtml(child));
            }
        };
        walk(root[0]);
        flush();

        const items = blocks.map(block => ({
            html: block.replace(/^(?:\s|<br>|&nbsp;)+|(?:\s|<br>|&nbsp;)+$/g, ''),
            text: cleanText(cheerio.load(`<div>${block.replace(/<br>/g, ' ')}</div>`, null, false).root().text()),
            hasImg: /<img\s/i.test(block),
        })).filter(item => item.text || item.hasImg);

        // Cabeçalho/créditos no topo: remove enquanto os primeiros parágrafos forem isso.
        let start = 0;
        while (start < items.length && start < 4) {
            const text = items[start].text;
            const isLead = text.length <= 160 && (HEADING_RE.test(text) || PROLOGUE_HEADING_RE.test(text) || this.isCreditLine(text));
            if (!isLead) break;
            start++;
        }

        const body = items.slice(start);
        const kept = body.filter((item, i) => !this.isJunkParagraph(item.text, item.hasImg, i, body.length));
        return {
            html: kept.map(item => `<p>${item.html}</p>`).join(''),
            paragraphs: kept.map(item => item.text),
        };
    }

    isCreditLine(text) {
        return text.length <= 160 && (CREDIT_RE.test(text) || CREDIT_ABBR_RE.test(text));
    }

    isJunkParagraph(text, hasImg = false, position = 0, total = 1) {
        if (!text) return !hasImg;
        if (CODE_FENCE_RE.test(text)) return true;
        if (this.isCreditLine(text)) return true;
        if (text.length <= 300 && (PROMO_RE.test(text) || URL_ONLY_RE.test(text))) return true;
        const nearEdge = position < 3 || position >= total - 3;
        if (nearEdge && text.length <= 200 && AUTHOR_PROMO_RE.test(text)) return true;
        return false;
    }

    // Lançamentos: /sort/latest-release (20 obras, ordenadas pela atualização mais recente).
    async getLatestReleases() {
        try {
            const items = this.parseListing(await this.getHtml(`${BASE_URL}/sort/latest-release`));
            return items.map(({ url, title, chapter, imageUrl }) => ({ url, title, chapter, imageUrl }));
        } catch (error) {
            console.error('FreeWebNovel: erro nos lançamentos:', error.message);
            throw error;
        }
    }
}

module.exports = new FreeWebNovelProvider();
