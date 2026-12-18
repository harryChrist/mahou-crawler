const axios = require('axios');
const cheerio = require('cheerio');
const BaseProvider = require('@/template/BaseProvider');

// RoliaScan (roliascan.com) — WordPress com tema próprio "mangapeak" atrás do Cloudflare. O site
// mistura manga/manhwa/manhua/novel; este provider é ESTRITAMENTE novel. Estudo completo, rotas,
// custos e decisões: docs/providers/roliascan.md.
//
// Caminhos usados (todos públicos, sem login, sem token):
//  - Listagem/busca: POST /wp-json/manga/v1/load  {page, search, types:'["Novel"]', ...}
//    (o próprio /browse/?type=novel chama isso; 24 por página; o filtro de tipo é no servidor e a
//    busca casa título, nomes alternativos e sinopse). Conferimos `type === 'Novel'` de novo aqui.
//  - Página da obra: GET /manga/<slug>/ (HTML; JSON-LD Book/ComicSeries diz o tipo).
//  - Lista de capítulos: GET /auth/manga-chapters?manga_id=&offset=&limit=500&order=ASC (JSON,
//    máx. 500 por página — o site ignora limit maior). Comentário no manga.js do site: "abuse is
//    limited per IP by nginx" -> concorrência 2 e intervalo mínimo entre requests.
//  - Capítulo: GET /read/<slug>/ch<N>-<id>/ (texto já vem no HTML, em .reader-text).
//  - Lançamentos: GET /home/ (bloco "Recently Added Novels", #novels-slider-container).
// O slug NÃO serve pra saber o tipo: há manhwa com slug "-novel" (omniscient-first-person-s-
// viewpoint-novel é manhwa; a novel é ...-novel-novel) e novel sem "-novel" (shadow-slave).

const BASE_URL = 'https://roliascan.com';
const HOST_RE = /^(?:www\.)?roliascan\.com$/i;

const HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept-Language': 'en-US,en;q=0.9',
};

const REQUEST_TIMEOUT_MS = 20000;
const MIN_INTERVAL_MS = 350;          // intervalo mínimo entre o início de dois requests
const CHAPTER_PAGE_SIZE = 500;        // teto do /auth/manga-chapters
const CHAPTER_CONCURRENCY = 2;
const BROWSE_PAGE_SIZE = 24;          // tamanho fixo da página do /wp-json/manga/v1/load
const BROWSE_MAX_PAGES = 20;          // 187 novels hoje = 8 páginas; teto de segurança
const MAX_RETRIES = 4;
const MAX_RETRY_WAIT_MS = 60000;

// Tipos de obra que o site usa (filtro do /browse e badges). Só 'Novel' passa.
const COMIC_TYPES = ['manga', 'manhwa', 'manhua', 'webtoon', 'comic'];

// Desafio do Cloudflare (não tentamos resolver — paramos e avisamos).
const CF_CHALLENGE_RE = /<title>\s*Just a moment\.\.\.\s*<\/title>|cf-chl-|challenge-platform\/h\//i;

// ------------------------------------------------------------------ Limpeza do texto
// Padrões achados amostrando 42 capítulos de 33 novels (ver docs). Todos são aplicados por
// PARÁGRAFO inteiro e com teto de tamanho, pra nunca derrubar parágrafo de história.

// Crédito de tradução/edição: "Translator: AtlasStudios Editor: AtlasStudios" (Lord of the
// Mysteries, todo capítulo). Aceita em qualquer posição (às vezes vem no fim).
const CREDIT_RE = /^(?:translator|translated by|translation by|editor|edited by|proofreader|proofread by|raw provider)s?\s*[:：\-–]\s*\S/i;
// Só abreviações, linha inteira de créditos: "TL: Foo | ED: Bar".
const CREDIT_ABBR_RE = /^(?:(?:TL|ED|PR|TLC|QC|T\/L|E\/D)\s*[:：]\s*[^|/,]{1,40}?\s*(?:[|/,]\s*|$))+$/;
// "By: xImpulse" no topo (Damn Reincarnation cap. 1) — só nos primeiros parágrafos.
const BYLINE_RE = /^by\s*[:：]\s*\S[^.!?]{0,40}$/i;
// Cabeçalho repetido no 1º parágrafo: "Episode 89: Partner (2)", "Chapter 16: 374.5",
// "Chapter 497.20 – Side Story 6 Part 3", "Prologue – There are three ways ...".
const HEADING_RE = /^(?:chapter|chap\.?|ch\.|episode|ep\.)\s*\d+(?:[.,]\d+)*(?:\s*[:：\-–—.|=]\s*.{0,150}|\s+[^.!?"“”]{1,100}|\s*)$/i;
const PROLOGUE_HEADING_RE = /^(?:prologue|epilogue)(?:\s*[:：\-–—.|]\s*.{0,120}|\s*)$/i;
// Cerca de bloco de código vazada do markdown de origem: "```" (Immortality Through Array
// Formations cap. 458, no começo e no meio).
const CODE_FENCE_RE = /^`{3,}[\w-]*$/;
// Propaganda/marca d'água — defensivo: NÃO apareceu nas amostras, mas é o tipo de linha que site
// agregador injeta. Só derruba parágrafo curto (<= 300 chars) que case com isso.
const PROMO_RE = /(?:patreon\.com|ko-?fi\.com|discord\.gg|discord\.com\/invite|paypal\.me|buymeacoffee\.com|roliascans?\.(?:com|org)|\brolia ?scans?\b|read (?:the )?(?:latest|advanced?|more|next|new) chapters? (?:at|on)|support (?:us|me|the translators?) on (?:patreon|ko-?fi)|join (?:our|the) discord|(?:this|the) (?:chapter|content) (?:is|was) (?:upload(?:ed)?|update[d]?|taken|stolen) (?:first )?(?:at|from|on|by))/i;
const URL_ONLY_RE = /^(?:https?:\/\/|www\.)\S+$/i;
// Página de capítulo trancado/expirado (defensivo; o texto "This content is not available
// anymore" é o do bloco #access-denied-container do próprio tema).
const LOCKED_TEXT_RE = /(?:this (?:chapter|content) is (?:locked|not available anymore)|unlock (?:this|the) chapter|purchase (?:this|the) chapter|\bcoins? to (?:read|unlock)|early access|log ?in to (?:read|continue|unlock))/i;

// Tags inline preservadas dentro do <p>; o resto é desembrulhado (fica só o texto).
const INLINE_KEEP = new Set(['em', 'i', 'strong', 'b', 'u', 's', 'sup', 'sub', 'br']);
const BLOCK_TAGS = new Set(['p', 'div', 'section', 'article', 'main', 'blockquote', 'center', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'figure', 'table', 'tbody', 'tr', 'td']);
const JUNK_SELECTOR = [
    'script', 'style', 'noscript', 'iframe', 'ins', 'form', 'button', 'input', 'select', 'textarea',
    'svg', 'canvas', 'video', 'audio', 'object', 'embed', 'template', 'link', 'meta', 'nav', 'footer',
    '.rolia-ad-slot', '[data-ad-zone]', '.adsbygoogle', '[data-type="_mgwidget"]', '.nohori',
    '[id^="pf-"]', '[id^="div-gpt-ad"]', '.ads', '.ad', '.advertisement', '.share', '.sharedaddy',
].join(',');

// Pedido de voto/assinatura no fim do título (novels chinesas): "【First Subscription Request!!!】".
const TITLE_BEGGING_RE = /\s*[【\[][^】\]]*(?:subscri|monthly ticket|recommendation ticket|vote|begging|seeking|request)[^】\]]*[】\]]/gi;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const cleanText = (value) => String(value ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();

class RoliaScanProvider extends BaseProvider {
    constructor() {
        super('roliascan', BASE_URL, 'novel');
        this.minIntervalMs = MIN_INTERVAL_MS;
        this.nextSlot = 0;
        // Tamanhos de página como propriedade só pra os testes offline usarem fixtures pequenas.
        this.chapterPageSize = CHAPTER_PAGE_SIZE;
        this.browsePageSize = BROWSE_PAGE_SIZE;
    }

    // ------------------------------------------------------------------ HTTP
    // Espaça o INÍCIO dos requests (vale também com concorrência 2).
    async throttle() {
        const now = Date.now();
        const slot = Math.max(now, this.nextSlot);
        this.nextSlot = slot + this.minIntervalMs;
        if (slot > now) await sleep(slot - now);
    }

    // Request com timeout, nova tentativa com backoff só em 5xx/rede, 429 respeitando Retry-After
    // (limitado), e parada imediata em 403/desafio do Cloudflare (não insistimos).
    async request(config) {
        const url = config.url;
        for (let attempt = 1; ; attempt++) {
            await this.throttle();
            try {
                const response = await axios({
                    timeout: REQUEST_TIMEOUT_MS,
                    maxRedirects: 5,
                    ...config,
                    headers: { ...HEADERS, ...(config.headers || {}) },
                });
                if (typeof response.data === 'string' && CF_CHALLENGE_RE.test(response.data)) {
                    throw this.fatal(`RoliaScan: desafio do Cloudflare em ${url} — requisição abortada`);
                }
                return response;
            } catch (error) {
                if (error.roliaFatal) throw error;
                const status = error.response?.status;
                const body = typeof error.response?.data === 'string' ? error.response.data : '';
                if (status === 403 || (status === 503 && CF_CHALLENGE_RE.test(body))) {
                    throw this.fatal(`RoliaScan: acesso bloqueado (HTTP ${status}) em ${url} — possível bloqueio/desafio do Cloudflare`);
                }
                if (status === 404) throw this.fatal(`RoliaScan: página não encontrada (404): ${url}`);
                if (status === 429) {
                    if (attempt >= MAX_RETRIES) throw this.fatal(`RoliaScan: limite de requisições (429) persistente em ${url}`);
                    const retryAfter = Number(error.response.headers?.['retry-after']);
                    const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 5000 * attempt;
                    await sleep(Math.min(wait, MAX_RETRY_WAIT_MS));
                    continue;
                }
                if (status && status < 500) throw this.fatal(`RoliaScan: HTTP ${status} em ${url}`);
                if (attempt >= MAX_RETRIES) {
                    throw this.fatal(`RoliaScan: falha ao acessar ${url} após ${attempt} tentativas (${status ? `HTTP ${status}` : error.code || error.message})`);
                }
                await sleep(1000 * 2 ** (attempt - 1));
            }
        }
    }

    fatal(message) {
        const error = new Error(message);
        error.roliaFatal = true;
        return error;
    }

    async getHtml(url) {
        const { data } = await this.request({ method: 'GET', url, headers: { Accept: 'text/html,application/xhtml+xml' }, responseType: 'text' });
        return String(data);
    }

    async getJson(url, params, referer) {
        const { data } = await this.request({
            method: 'GET', url, params,
            headers: { Accept: 'application/json', ...(referer ? { Referer: referer } : {}) },
        });
        return data;
    }

    async postJson(url, body, referer) {
        const { data } = await this.request({
            method: 'POST', url, data: body,
            headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(referer ? { Referer: referer } : {}) },
        });
        return data;
    }

    // Executa fn sobre items com no máximo `limit` em paralelo, preservando a ordem.
    async mapLimit(items, limit, fn) {
        const results = new Array(items.length);
        let next = 0;
        const worker = async () => {
            while (next < items.length) {
                const i = next++;
                results[i] = await fn(items[i], i);
            }
        };
        await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
        return results;
    }

    // ------------------------------------------------------------------ URLs
    // Aceita com/sem www, http/https, sem esquema, caminho relativo, query string e #hash; devolve
    // sempre https://roliascan.com<caminho>/ (o site usa barra final em /manga/ e /read/).
    normalizeUrl(input) {
        let raw = String(input ?? '').trim();
        if (!raw) throw new Error('RoliaScan: URL vazia');
        if (raw.startsWith('//')) raw = `https:${raw}`;
        else if (raw.startsWith('/')) raw = `${BASE_URL}${raw}`;
        else if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
        let parsed;
        try {
            parsed = new URL(raw);
        } catch {
            throw new Error(`RoliaScan: URL inválida "${input}"`);
        }
        if (!HOST_RE.test(parsed.hostname)) throw new Error(`RoliaScan: URL não é do roliascan.com: "${input}"`);
        let path = parsed.pathname.replace(/\/{2,}/g, '/');
        if (/^\/(?:manga|read)\//.test(path) && !path.endsWith('/')) path += '/';
        return `${BASE_URL}${path}`;
    }

    // URL da obra a partir de /manga/<slug>/ ou de um capítulo /read/<slug>/<cap>/.
    seriesUrlFrom(input) {
        const url = this.normalizeUrl(input);
        const match = /^https:\/\/roliascan\.com\/(?:manga|read)\/([^/]+)\//.exec(url);
        if (!match) throw new Error(`RoliaScan: URL de obra inválida "${input}" (esperado /manga/<slug>/)`);
        return `${BASE_URL}/manga/${match[1]}/`;
    }

    chapterUrlFrom(input) {
        const url = this.normalizeUrl(input);
        if (!/^https:\/\/roliascan\.com\/read\/[^/]+\/[^/]+\/$/.test(url)) {
            throw new Error(`RoliaScan: URL de capítulo inválida "${input}" (esperado /read/<slug>/ch<N>-<id>/)`);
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

    // "Shadow Slave (Novel)" -> "Shadow Slave": o sufixo é só a marca do site pra separar da
    // adaptação em quadrinhos com o mesmo nome.
    cleanSeriesTitle(title) {
        return cleanText(title).replace(/\s*\((?:web ?)?novel\)\s*$/i, '').trim();
    }

    // ------------------------------------------------------------------ Tipo da obra
    normalizeType(value) {
        const type = cleanText(value).toLowerCase();
        if (!type) return null;
        if (type === 'novel' || type === 'web novel' || type === 'light novel') return 'novel';
        if (COMIC_TYPES.includes(type)) return type;
        return type;
    }

    // Erro padrão de obra que não é novel (mensagem pedida pelo pipeline).
    notNovelError(type) {
        return new Error(`RoliaScan: esta obra não é novel (tipo: ${type || 'desconhecido'})`);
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
                // JSON-LD quebrado não derruba a página; os outros marcadores decidem.
            }
        });
        return objects;
    }

    // ------------------------------------------------------------------ Página da obra
    // Lê os metadados de /manga/<slug>/. O tipo vem de três marcadores independentes:
    //  1. JSON-LD: {"@type":"Book","genre":"Novel"} vs {"@type":"ComicSeries","genre":"Manhwa"}
    //  2. badge de tipo ao lado do título ("Novel" / "Manhwa" ...)
    //  3. <title>: "<Nome> Novel | Read Online Free at roliascan.com"
    // Regra estrita: todos os marcadores presentes têm que dizer Novel (e ao menos um presente).
    parseNovelPage(html, pageUrl) {
        const $ = cheerio.load(html);
        const ld = this.parseJsonLd($).find(obj => /^(?:Book|ComicSeries|CreativeWorkSeries|BookSeries)$/.test(obj['@type'])) || {};

        const markers = [];
        if (ld.genre) markers.push(this.normalizeType(Array.isArray(ld.genre) ? ld.genre[0] : ld.genre));
        else if (ld['@type'] === 'ComicSeries') markers.push('comic');

        const h1 = $('h1').first();
        const infoBox = h1.parent();
        const badge = infoBox.find('span').filter((_, el) => /^(?:novel|manga|manhwa|manhua|webtoon|comic)$/i.test(cleanText($(el).text()))).first();
        if (badge.length) markers.push(this.normalizeType(badge.text()));

        const titleTag = /\s(Novel|Manga|Manhwa|Manhua|Webtoon|Comic)\s*\|\s*Read/i.exec($('title').first().text());
        if (titleTag) markers.push(this.normalizeType(titleTag[1]));

        const nonNovel = markers.find(type => type && type !== 'novel');
        const type = nonNovel || (markers.includes('novel') ? 'novel' : null);

        const mangaId = $('body').attr('data-manga-id')
            || $('.chapter-list[data-manga-id]').attr('data-manga-id')
            || $('[data-manga-id]').first().attr('data-manga-id')
            || null;

        const rawTitle = cleanText(h1.text())
            || cleanText(String(ld.name || '').replace(/\s*\|.*$/, '').replace(/\s+(?:Novel|Manga|Manhwa|Manhua)$/i, ''));
        const title = this.cleanSeriesTitle(rawTitle);

        // Nomes alternativos: <p> logo depois do <h1>, separados por " / " (às vezes " | ").
        const altP = h1.nextAll('p').first();
        const altTitles = altP.length && altP.prev()[0] === h1[0]
            ? cleanText(altP.text()).split(/\s+[/|]\s+/).map(cleanText).filter(Boolean)
            : [];
        const titles = [...new Set([title, ...altTitles].filter(Boolean))];

        // Autor: JSON-LD (string única, várias pessoas separadas por vírgula) ou o bloco de autor.
        const ldAuthor = Array.isArray(ld.author) ? ld.author.map(a => a?.name || a).join(', ') : (ld.author?.name || ld.author || '');
        const authorText = cleanText(ldAuthor) || cleanText(infoBox.children('div').filter((_, el) => !$(el).find('span,a,button').length).first().text());
        const author = [...new Set(authorText.split(/\s*[,;]\s*|\s+&\s+/).map(cleanText).filter(name => name && !/^(?:n\/?a|unknown|updating)$/i.test(name)))];

        const genres = [...new Set(infoBox.find('a[href*="/tag/"]').map((_, el) => cleanText($(el).text())).get().filter(Boolean))];

        const description = $('#description-content-tab');
        const paragraphs = description.find('p').map((_, el) => cleanText($(el).text())).get().filter(Boolean);
        const synopsis = (paragraphs.length ? paragraphs.join('\n\n') : cleanText(description.text()))
            || cleanText($('meta[property="og:description"]').attr('content'));

        const statusBadge = infoBox.find('span').filter((_, el) => /^(?:ongoing|completed|hiatus|cancelled|canceled|dropped)$/i.test(cleanText($(el).text()))).first();
        const status = cleanText(ld.status) || cleanText(statusBadge.text()) || null;

        // Capa: o arquivo original (manga-<id>-cover-<ts>.<ext>) é o maior que o site serve; se
        // algum dia vier com sufixo de miniatura do WordPress (-300x450), removemos.
        const cover = ld.image?.url || ld.image || $('meta[property="og:image"]').attr('content')
            || $('img[alt^="Cover for"]').attr('src') || null;
        const coverUrl = cover ? this.absoluteUrl(String(cover).replace(/-\d{2,4}x\d{2,4}(\.\w+)$/, '$1')) : null;

        return {
            url: pageUrl,
            mangaId,
            type,
            typeMarkers: markers,
            title,
            titles,
            author,
            genres,
            synopsis,
            status,
            coverUrl,
            declaredChapters: Number.isFinite(Number(ld.numberOfEpisodes)) ? Number(ld.numberOfEpisodes) : null,
        };
    }

    assertNovel(info) {
        if (info.type !== 'novel') throw this.notNovelError(info.type);
    }

    // ------------------------------------------------------------------ Lista de capítulos
    async fetchChapterItems(mangaId, referer) {
        const endpoint = `${BASE_URL}/auth/manga-chapters`;
        const params = (offset) => ({ manga_id: mangaId, offset, limit: this.chapterPageSize, order: 'ASC' });
        const first = await this.getJson(endpoint, params(0), referer);
        if (!first || first.success !== true || !Array.isArray(first.chapters)) {
            throw new Error(`RoliaScan: resposta inesperada da lista de capítulos (manga_id=${mangaId})`);
        }
        const total = Number(first.total) || first.chapters.length;
        const offsets = [];
        for (let offset = this.chapterPageSize; offset < total; offset += this.chapterPageSize) offsets.push(offset);

        const pages = await this.mapLimit(offsets, CHAPTER_CONCURRENCY, offset => this.getJson(endpoint, params(offset)));
        const items = [first, ...pages].flatMap(page => (Array.isArray(page?.chapters) ? page.chapters : []));

        // Capítulo novo publicado no meio da coleta: a última página ainda diz has_more.
        let last = pages.length ? pages[pages.length - 1] : first;
        let offset = (offsets.length ? offsets[offsets.length - 1] : 0) + this.chapterPageSize;
        for (let guard = 0; last?.has_more && guard < 20; guard++, offset += this.chapterPageSize) {
            last = await this.getJson(endpoint, params(offset));
            if (!Array.isArray(last?.chapters) || !last.chapters.length) break;
            items.push(...last.chapters);
        }
        return { items, total };
    }

    // Item da API com marcação de bloqueio. A API pública de hoje NÃO tem nenhum campo assim (os
    // 65.175 itens amostrados só têm id/chapter/title/date/chapter_type/group_*/language/likes/url)
    // — isto é defensivo, pro dia em que o tema ganhar capítulo pago/antecipado.
    isLockedItem(item) {
        const flags = ['locked', 'is_locked', 'premium', 'is_premium', 'paid', 'is_paid', 'vip', 'is_vip', 'early_access', 'is_early_access', 'requires_login', 'coins', 'coin', 'price', 'cost'];
        if (flags.some(key => {
            const value = item[key];
            return value === true || value === 1 || (typeof value === 'string' && /^(?:1|true|yes)$/i.test(value)) || (typeof value === 'number' && value > 0);
        })) return true;
        if (typeof item.status === 'string' && /lock|premium|paid|early/i.test(item.status)) return true;
        // Marcação no começo do título: "🔒 ...", "[Locked] ...", "(Premium) ...".
        return /^\s*(?:🔒|[[(](?:locked|premium|early access|paid)[\])])/i.test(String(item.title || ''));
    }

    // Número do capítulo: campo `chapter` da API; reserva = slug da URL (ch197-1-500376 -> 197.1).
    parseChapterNumber(item) {
        const fromField = Number.parseFloat(String(item.chapter ?? '').replace(',', '.'));
        if (Number.isFinite(fromField)) return fromField;
        const slug = /\/ch(\d+(?:-\d+)?)-\d+\/?$/.exec(String(item.url || ''));
        return slug ? Number.parseFloat(slug[1].replace('-', '.')) : NaN;
    }

    // Nome do capítulo sem o prefixo "Chapter N -/:" (o pipeline usa `capitulo` + index).
    //  - prefixo com a palavra Chapter/Ch. sai sempre ("Chapter 82: X" no índice 83 -> "X"),
    //  - "N: X" / "N. X" / "Episode N: X" só sai quando N == índice (senão é numeração da obra
    //    original e carrega informação: "Episode 89: Partner (2)" no índice 274 fica intacto),
    //  - título que é só "Chapter N" vira "Chapter <index>" (ORV: o cap. 2 do site se chama
    //    "Chapter 1" — número conflitante no nome só confunde); "Episode N" sozinho fica.
    //  - prefixo dobrado ("Chapter 80 80 – Investing", "Chapter 296 Chapter 283 ...") sai em até 3
    //    passadas.
    cleanChapterName(rawTitle, index) {
        let title = cleanText(rawTitle).replace(TITLE_BEGGING_RE, '').trim();
        if (!title || /^n\/?a$/i.test(title)) return `Chapter ${index}`;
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

    // Monta a lista final. Regras (ver docs, "Estratégia de index"):
    //  - index = número do capítulo no SITE (campo `chapter`, que também está no slug da URL
    //    /read/<slug>/ch<N>-<id>/ — mesmo número, então é estável entre coletas);
    //  - ordem = index crescente; buracos de numeração do site ficam como buracos;
    //  - mesmo número duas vezes (outro grupo/versão): fica o de menor id (o mais antigo, que não
    //    muda quando outro grupo sobe a mesma), o resto vai pra `skipped`;
    //  - fora da lista: bloqueado (`locked`), capítulo em imagem, idioma != en, sem número.
    buildChapterList(items) {
        const byIndex = new Map();
        const seenIds = new Set();
        const locked = [];
        const skipped = [];

        for (const item of items) {
            if (!item || !item.url) continue;
            const id = String(item.id ?? item.url);
            if (seenIds.has(id)) continue;
            seenIds.add(id);

            let url;
            try {
                url = this.normalizeUrl(item.url);
            } catch {
                skipped.push({ url: String(item.url), motivo: 'url fora do site' });
                continue;
            }
            const index = this.parseChapterNumber(item);
            const entry = { id: Number(item.id) || 0, index, url, rawTitle: item.title };

            if (this.isLockedItem(item)) {
                locked.push({ index: Number.isFinite(index) ? index : null, url, title: cleanText(item.title) });
                continue;
            }
            if (item.chapter_type && item.chapter_type !== 'text') {
                skipped.push({ url, motivo: `capítulo em imagem (${item.chapter_type})` });
                continue;
            }
            if (item.language && !/^en\b/i.test(item.language)) {
                skipped.push({ url, motivo: `idioma ${item.language}` });
                continue;
            }
            if (!Number.isFinite(index)) {
                skipped.push({ url, motivo: 'sem número de capítulo' });
                continue;
            }
            const current = byIndex.get(index);
            if (!current) {
                byIndex.set(index, entry);
            } else {
                const [keep, drop] = entry.id && (!current.id || entry.id < current.id) ? [entry, current] : [current, entry];
                byIndex.set(index, keep);
                skipped.push({ url: drop.url, motivo: `número ${index} repetido (mantido ${keep.url})` });
            }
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
        return { chapters, locked, skipped };
    }

    // ------------------------------------------------------------------ Rotas
    async searchNovel(query) {
        try {
            const items = await this.fetchNovelListing(String(query ?? '').trim());
            return this.mapListingItems(items);
        } catch (error) {
            console.error('RoliaScan: erro na busca:', error.message);
            throw error;
        }
    }

    // Percorre o /wp-json/manga/v1/load já filtrado por tipo Novel (q vazio = catálogo inteiro).
    async fetchNovelListing(search) {
        const items = [];
        for (let page = 1; page <= BROWSE_MAX_PAGES; page++) {
            const data = await this.postJson(`${BASE_URL}/wp-json/manga/v1/load`, {
                page,
                search,
                years: '[]',
                genres: '[]',
                types: '["Novel"]',
                statuses: '[]',
                sort: 'post_desc',
                genreMatchMode: 'any',
            }, `${BASE_URL}/browse/?type=novel`);
            if (!Array.isArray(data)) throw new Error('RoliaScan: resposta inesperada da listagem (/wp-json/manga/v1/load)');
            items.push(...data);
            if (data.length < this.browsePageSize) break;
        }
        return items;
    }

    // Segunda trava do filtro: só passa item com type === 'Novel' (sem type = fora).
    mapListingItems(items) {
        const seen = new Set();
        const results = [];
        for (const item of items || []) {
            if (this.normalizeType(item?.type) !== 'novel') continue;
            let url;
            try {
                url = this.seriesUrlFrom(item.url);
            } catch {
                continue;
            }
            if (seen.has(url)) continue;
            seen.add(url);
            results.push({
                url,
                title: this.cleanSeriesTitle(item.title),
                imageUrl: this.absoluteUrl(item.cover),
                // A listagem não traz o último capítulo (só a página/lista da obra) — null aqui.
                chapter: null,
                status: cleanText(item.status) || null,
            });
        }
        return results;
    }

    async readNovelInfo(novelUrl) {
        try {
            const seriesUrl = this.seriesUrlFrom(novelUrl);
            const html = await this.getHtml(seriesUrl);
            const info = this.parseNovelPage(html, seriesUrl);
            // Checagem de tipo ANTES de gastar requests com a lista de capítulos.
            this.assertNovel(info);
            if (!info.mangaId) throw new Error(`RoliaScan: id da obra não encontrado em ${seriesUrl}`);

            const { items, total } = await this.fetchChapterItems(info.mangaId, seriesUrl);
            const { chapters, locked, skipped } = this.buildChapterList(items);
            return this.composeNovelInfo(info, chapters, locked, skipped, total);
        } catch (error) {
            console.error('RoliaScan: erro ao ler a obra:', error.message);
            throw error;
        }
    }

    composeNovelInfo(info, chapters, locked, skipped, siteTotal) {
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
            // Extras (fora do contrato mvlempyr; o pipeline ignora):
            lockedChapters: locked.length,
            lockedList: locked,
            skippedChapters: skipped.length,
            skippedList: skipped,
            siteChapterTotal: siteTotal ?? null,              // `total` da API de capítulos
            siteDeclaredChapters: info.declaredChapters,      // "N chapters" da página (JSON-LD)
        };
    }

    async downloadChapterBody(url, processImage = false) {
        const chapterUrl = this.chapterUrlFrom(url);
        const html = await this.getHtml(chapterUrl);
        let content = this.extractChapterContent(html, chapterUrl);
        if (processImage) {
            content = await this.processImagesInContent(content);
        }
        return { content: content.replace(/"/g, "'").replace(/\n/g, '') };
    }

    // Extrai e limpa o texto de uma página /read/. Lança erro (nunca devolve vazio) quando:
    // é capítulo de quadrinho (#reader-media / "Read Manhwa Online"), está restrito, sumiu ou
    // ficou vazio depois da limpeza.
    extractChapterContent(html, chapterUrl = '') {
        const $ = cheerio.load(html);
        const pageTitle = $('title').first().text();
        const titleType = /\|\s*Read\s+(Novel|Manga|Manhwa|Manhua|Webtoon|Comic)\s+Online/i.exec(pageTitle);
        const media = $('#reader-media');
        const mediaType = this.normalizeType(media.attr('data-manga-type'));
        const pageType = this.normalizeType(titleType?.[1]) || mediaType;
        if (pageType && pageType !== 'novel') {
            throw new Error(`RoliaScan: capítulo não é de novel (tipo: ${pageType}) — ${chapterUrl}`);
        }

        const reader = $('.reader-text').first();
        if (!reader.length) {
            if (media.length || $('#access-denied-container').length) {
                throw new Error(`RoliaScan: capítulo restrito ou sem texto no HTML (conteúdo só via API autenticada) — ${chapterUrl}`);
            }
            throw new Error(`RoliaScan: conteúdo do capítulo não encontrado — ${chapterUrl}`);
        }

        const { html: cleaned, paragraphs } = this.cleanChapterHtml(reader.html() || '');
        if (!paragraphs.length) throw new Error(`RoliaScan: conteúdo do capítulo vazio — ${chapterUrl}`);
        const fullText = paragraphs.join(' ');
        if (paragraphs.length <= 3 && LOCKED_TEXT_RE.test(fullText)) {
            throw new Error(`RoliaScan: capítulo bloqueado — ${chapterUrl}`);
        }
        return cleaned;
    }

    // Limpa o HTML de .reader-text e devolve só <p> de história. Devolve também os textos dos
    // parágrafos (usados pelos testes e pela checagem de vazio).
    cleanChapterHtml(rawHtml) {
        const $ = cheerio.load(`<div id="rs-root">${rawHtml}</div>`, null, false);
        const root = $('#rs-root');
        root.find(JUNK_SELECTOR).remove();
        // Comentários HTML (o texto vem de um app React: "<!-- -->" no meio de parágrafos).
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
        // <p>/<hN>/<li> são um parágrafo só (um <br> dentro fica dentro); <div> e afins com texto
        // solto viram um parágrafo por linha (o <br> quebra).
        const SINGLE_BLOCK = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'pre', 'td']);

        const walk = (node) => {
            for (const child of node.children || []) {
                if (child.type === 'text') {
                    buffer.push($.html(child));
                    continue;
                }
                if (child.type !== 'tag') continue;
                const tag = child.name.toLowerCase();
                if (tag === 'br') { flush(); continue; }
                if (tag === 'hr') { flush(); continue; }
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

        // Texto puro de cada bloco, pras regras de limpeza.
        const items = blocks.map(block => ({
            html: block.replace(/^(?:\s|<br>)+|(?:\s|<br>)+$/g, ''),
            text: cleanText(cheerio.load(`<div>${block.replace(/<br>/g, ' ')}</div>`, null, false).root().text()),
            hasImg: /<img\s/i.test(block),
        })).filter(item => item.text || item.hasImg);

        // Cabeçalho/créditos no topo: remove enquanto os primeiros parágrafos forem isso.
        let start = 0;
        while (start < items.length && start < 4) {
            const text = items[start].text;
            const isLead = text.length <= 160 && (HEADING_RE.test(text) || PROLOGUE_HEADING_RE.test(text) || BYLINE_RE.test(text) || this.isCreditLine(text));
            if (!isLead) break;
            start++;
        }

        const kept = items.slice(start).filter(item => !this.isJunkParagraph(item.text, item.hasImg));
        return {
            html: kept.map(item => `<p>${item.html}</p>`).join(''),
            paragraphs: kept.map(item => item.text),
        };
    }

    isCreditLine(text) {
        return text.length <= 160 && (CREDIT_RE.test(text) || CREDIT_ABBR_RE.test(text));
    }

    isJunkParagraph(text, hasImg = false) {
        if (!text) return !hasImg;
        if (CODE_FENCE_RE.test(text)) return true;
        if (this.isCreditLine(text)) return true;
        if (text.length <= 300 && (PROMO_RE.test(text) || URL_ONLY_RE.test(text))) return true;
        return false;
    }

    // Lançamentos: bloco "Recently Added Novels" do /home/ (15 novels, ordenadas pelo capítulo
    // mais recente; o bloco é montado pelo servidor só com obras do tipo Novel).
    async getLatestReleases() {
        try {
            const html = await this.getHtml(`${BASE_URL}/home/`);
            return this.parseLatestFromHome(html);
        } catch (error) {
            console.error('RoliaScan: erro nos lançamentos:', error.message);
            throw error;
        }
    }

    parseLatestFromHome(html) {
        const $ = cheerio.load(html);
        const container = $('#novels-slider-container');
        if (!container.length) throw new Error('RoliaScan: bloco "Recently Added Novels" não encontrado em /home/ (layout mudou?)');
        const results = [];
        const seen = new Set();
        container.find('a[href*="/manga/"]').each((_, el) => {
            const link = $(el);
            let url;
            try {
                url = this.seriesUrlFrom(link.attr('href'));
            } catch {
                return;
            }
            if (seen.has(url)) return;
            const card = link.parent();
            const chapterLink = card.find('a[href*="/read/"]').first();
            const img = card.find('img').first();
            const chapterNumber = /(\d+(?:\.\d+)?)/.exec(cleanText(chapterLink.text()));
            seen.add(url);
            results.push({
                url,
                title: this.cleanSeriesTitle(link.attr('title') || img.attr('alt') || link.text()),
                chapter: chapterNumber ? `Chapter ${chapterNumber[1]}` : (cleanText(chapterLink.text()) || null),
                imageUrl: this.absoluteUrl(img.attr('src') || img.attr('data-src')),
            });
        });
        return results;
    }
}

module.exports = new RoliaScanProvider();
