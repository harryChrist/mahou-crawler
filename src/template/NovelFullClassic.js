const { execFile } = require('child_process');
const axios = require('axios');
const cheerio = require('cheerio');
const BaseProvider = require('@/template/BaseProvider');

// Template do tema "NovelFull clássico" (páginas /slug.html e capítulos /slug/chapter-x.html).
// Serve novelfull.com (tema original, Bootstrap) e novelfull.net (fork com tema "fwn"): o que muda
// entre os dois fica em overrides nos providers finos (src/source/en/novelfull*.js).
// NÃO confundir com src/template/novelFull.js, que apesar do nome é o tema do NovelBin (puppeteer).
// Estudo completo dos sites, rotas e padrões de limpeza: docs/providers/novelfull.md.

// Navegador de desktop real: os dois domínios ficam atrás do Cloudflare (sem desafio JS no estudo),
// mas um UA de biblioteca é o primeiro sinal pra virar bloqueio.
const DEFAULT_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
};

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------
// Limitador de requisições por provider: no máximo N em voo e um intervalo mínimo entre inícios.
// Compartilhado por todas as rotas do mesmo provider (é um singleton por módulo), então duas
// chamadas simultâneas de /chapters não dobram a pressão no site.
// ---------------------------------------------------------------------------------------------
class RequestLimiter {
    constructor({ concurrency = 2, minIntervalMs = 400 } = {}) {
        this.concurrency = concurrency;
        this.minIntervalMs = minIntervalMs;
        this.active = 0;
        this.queue = [];
        this.lastStart = 0;
        this.timer = null;
    }

    schedule(fn) {
        return new Promise((resolve, reject) => {
            this.queue.push({ fn, resolve, reject });
            this._next();
        });
    }

    _next() {
        if (this.timer || this.active >= this.concurrency || this.queue.length === 0) return;
        const wait = this.lastStart + this.minIntervalMs - Date.now();
        if (wait > 0) {
            this.timer = setTimeout(() => { this.timer = null; this._next(); }, wait);
            return;
        }
        const job = this.queue.shift();
        this.active++;
        this.lastStart = Date.now();
        Promise.resolve()
            .then(job.fn)
            .then(job.resolve, job.reject)
            .finally(() => { this.active--; this._next(); });
        this._next();
    }
}

// ---------------------------------------------------------------------------------------------
// Texto
// ---------------------------------------------------------------------------------------------
// Caracteres invisíveis que o site deixa no meio do texto (visto: "\u200b  Chapter 2131: ..." no
// título e parágrafo só com "\u200b\u200b" em supreme-magus 1444).
const INVISIBLE_CHARS = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;

function cleanText(value) {
    return String(value ?? '')
        .replace(INVISIBLE_CHARS, '')
        .replace(/\u00A0/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function escapeHtml(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Comparação "solta" de títulos: só letras e dígitos, minúsculo.
const looseKey = (text) => cleanText(text).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');

function decimalsOf(value) {
    const text = String(roundTo(value, 8));
    const dot = text.indexOf('.');
    return dot === -1 ? 0 : text.length - dot - 1;
}

function roundTo(value, decimals) {
    const factor = 10 ** decimals;
    return Math.round(value * factor) / factor;
}

// ---------------------------------------------------------------------------------------------
// Títulos de capítulo
// ---------------------------------------------------------------------------------------------
// "Book 2 - Chapter 1 – ..." (novelfull.net mostra o livro no título quando o capítulo tem livro).
const VOLUME_PREFIX = /^(?:book|volume|vol\.?)\s*(\d+)\s*(?:[-–—:,.|]\s*|\s+(?=chapter\b))/i;
// "Chapter 12", "Chapter 975.1 - x", "Chapter 250.1Huo Yuhao", "Chapter 1498(END)", "Chapter - 1344, Ice Road".
const CHAPTER_NUMBER = /^(?:chapter|chap\.?|ch\.?)\s*[-–—:#]?\s*(\d+(?:\.\d+)?)(?!\d)/i;
// Sem a palavra "Chapter": "1. Challenged", "12 - Title", "3: Title" (a-date-with-faet no .net).
// Exige separador depois do número — "100 Years Later" não é capítulo 100.
const BARE_NUMBER = /^(\d+(?:\.\d+)?)(?=\s*[.:)\-–—]\s+\S)/;
const SEPARATORS = /^[\s\-–—:.,|)]+/;

/**
 * Quebra o título da lista em { volume, number, name }.
 * name = título sem "Book N -" e sem "Chapter N -/:"; também tira o 2º número que o .com cola
 * nos capítulos re-numerados ("Chapter 644 - 643: Completely Different" -> "Completely Different").
 * Sem texto sobrando ("Chapter 1796 - 1788", "Chapter 1501") o name vira o próprio título.
 */
function parseChapterTitle(rawTitle) {
    const title = cleanText(rawTitle);
    let rest = title;
    let volume = null;

    const volumeMatch = VOLUME_PREFIX.exec(rest);
    if (volumeMatch) {
        volume = Number(volumeMatch[1]);
        rest = rest.slice(volumeMatch[0].length).trim();
    }
    const titleWithoutVolume = rest;

    let number = null;
    const numberMatch = CHAPTER_NUMBER.exec(rest) || BARE_NUMBER.exec(rest);
    if (numberMatch) {
        number = parseFloat(numberMatch[1]);
        rest = rest.slice(numberMatch[0].length).replace(SEPARATORS, '');
        // Número da fonte original colado depois do número do site: "643: Completely Different",
        // "Chapter 643: Completely Different" (aparece assim no h4 do .com).
        const secondary = /^(?:chapter\s*)?\d+(?:\.\d+)?\s*:\s*(.+)$/i.exec(rest);
        if (secondary) rest = secondary[1];
        // Mesmo número repetido no começo do nome: "Chapter 1501 - 1501 Release That Witch: ...".
        const repeated = new RegExp(`^${numberMatch[1].replace('.', '\\.')}\\s+(?=\\D)`).exec(rest);
        if (repeated) rest = rest.slice(repeated[0].length);
        // Marcador de parte antes do nome: "Chapter 1740 (2) - Double Elements Armor (2)".
        const part = /^\(\d+\)\s*[-–—:]\s*(.+)$/.exec(rest);
        if (part) rest = part[1];
        // Título que é só número repetido ("Chapter 2134 - Chapter 2134", "Chapter 1796 - 1788").
        if (/^(?:chapter\s*)?\d+(?:\.\d+)?$/i.test(rest)) rest = '';
    }

    return { title, volume, number, name: cleanText(rest) || titleWithoutVolume || title };
}

// ---------------------------------------------------------------------------------------------
// Estratégia de índice (ver docs/providers/novelfull.md, seção "Estratégia de índice")
// ---------------------------------------------------------------------------------------------
// Fração mínima dos capítulos NUMERADOS que precisam formar a sequência crescente pra usar o
// número do título. Abaixo disso (ex.: Coiling Dragon no .com, que reinicia "Chapter 1" a cada
// livro sem dizer o livro) vale a posição na lista.
const TITLE_MODE_MIN_COVERAGE = 0.8;
// Fração mínima de títulos com "Chapter N" (abaixo disso a obra não numera pelo título, ex.:
// "Arc F1.11 | Chapter 7", "The Aftermath – Part 5").
const TITLE_MODE_MIN_NUMBERED = 0.5;

/**
 * Maior subsequência estritamente crescente com desempate determinístico: entre as de mesmo
 * tamanho, escolhe sempre o elemento MAIS ANTIGO em cada passo. Assim, número repetido mantém o
 * primeiro como âncora (1906 (6), 1906 (5) -> o primeiro fica 1906) e acrescentar capítulos no fim
 * não muda a escolha das âncoras antigas.
 * @param {number[]} values
 * @returns {Set<number>} posições (em `values`) que são âncoras
 */
function anchorPositions(values) {
    const n = values.length;
    if (n === 0) return new Set();
    const lengths = new Array(n);
    const tails = []; // tails[k] = menor valor que termina uma sequência de tamanho k+1
    for (let i = 0; i < n; i++) {
        let lo = 0;
        let hi = tails.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (tails[mid] < values[i]) lo = mid + 1; else hi = mid;
        }
        tails[lo] = values[i];
        lengths[i] = lo + 1;
    }
    const best = tails.length;
    const byLength = Array.from({ length: best + 1 }, () => []);
    for (let i = 0; i < n; i++) byLength[lengths[i]].push(i);

    const anchors = new Set();
    let current = byLength[best][0];
    anchors.add(current);
    for (let len = best - 1; len >= 1; len--) {
        const candidates = byLength[len];
        const previous = candidates.find(j => j < current && values[j] < values[current]);
        anchors.add(previous);
        current = previous;
    }
    return anchors;
}

/**
 * Valores para uma sequência de k capítulos entre as âncoras `from` e `to` (exclusivo).
 * Passo decimal FIXO de 0.01 (só diminui — 0.001... — quando os k não cabem antes de `to`).
 * Ex.: 717 -> [717.01] antes de 718; 975 -> [975.01] antes de 975.1; 80.2 -> [80.21] antes de 80.3.
 * Por que não 0.1: o passo não pode depender do tamanho da sequência, senão uma sequência no fim
 * da lista que cresce (a-date-with-faet no .net: 38 "Extras/Aftermath" depois do 149) mudaria
 * todos os índices ao passar de 9 para 10 itens. Com 0.01 fixo, só muda acima de 99 sem número
 * seguidos — e o índice de um capítulo continua o mesmo quando ele deixa de ser o último.
 */
function interpolate(from, to, count) {
    // Comparação arredondada: 975.1 - 975 dá 0.10000000000002274 em ponto flutuante, e sem isso
    // o passo "caberia" no limite e colidiria com a âncora (ex.: 975.1 com passo 0.1).
    const limit = roundTo(to, 8);
    let decimals = 2;
    while (roundTo(from + count * 10 ** -decimals, 8) >= limit && decimals < 8) decimals++;
    const step = 10 ** -decimals;
    const places = Math.max(decimalsOf(from), decimals);
    return Array.from({ length: count }, (_, i) => roundTo(from + step * (i + 1), places));
}

/**
 * Índices de um grupo (um volume, ou a obra inteira) em ordem de leitura.
 * @param {{number: number|null}[]} items
 * @returns {{ mode: 'titulo'|'posicao', values: number[], sources: string[], stats: object }}
 */
function indexGroup(items) {
    const numbered = [];
    items.forEach((item, position) => {
        if (Number.isFinite(item.number)) numbered.push({ position, value: item.number });
    });
    const anchorSet = anchorPositions(numbered.map(n => n.value));
    const anchorByPosition = new Map();
    numbered.forEach((n, i) => { if (anchorSet.has(i)) anchorByPosition.set(n.position, n.value); });

    const stats = {
        total: items.length,
        numerados: numbered.length,
        ancoras: anchorByPosition.size,
        semNumero: items.length - numbered.length,
        foraDeSequencia: numbered.length - anchorByPosition.size,
    };

    if (items.length === 0) return { mode: 'titulo', values: [], sources: [], stats };

    // Modo título: metade ou mais com número E esses números quase todos em sequência crescente.
    // (Coiling Dragon no .com: 806/808 numerados, mas só 64 em sequência -> posição. Livro curto com
    // 4 capítulos + 2 posfácios -> título, os posfácios ficam intermediários.)
    const titleMode = numbered.length >= items.length * TITLE_MODE_MIN_NUMBERED
        && anchorByPosition.size >= numbered.length * TITLE_MODE_MIN_COVERAGE;
    if (!titleMode) {
        return {
            mode: 'posicao',
            values: items.map((_, i) => i + 1),
            sources: items.map(() => 'posicao'),
            stats,
        };
    }

    const values = new Array(items.length);
    const sources = new Array(items.length);
    let lastAnchor = null; // valor da âncora anterior
    let pending = [];      // posições sem âncora esperando a próxima âncora

    const flush = (nextAnchor) => {
        if (pending.length === 0) return;
        let from;
        let to;
        if (lastAnchor === null) {
            // Antes da 1ª âncora (Prologue antes do Chapter 1 ou do 1.1): entre o inteiro anterior
            // e a 1ª âncora -> Prologue = 0.01.
            to = nextAnchor;
            from = Math.floor(nextAnchor) - 1;
        } else {
            from = lastAnchor;
            // Sem próxima âncora (fim da lista): sem teto, passo 0.01 — os mesmos valores que a
            // sequência terá quando o próximo "Chapter N" (N >= lastAnchor + 1) aparecer, desde que
            // caibam até 99 entre eles.
            to = nextAnchor ?? Infinity;
        }
        interpolate(from, to, pending.length).forEach((value, i) => {
            values[pending[i]] = value;
            sources[pending[i]] = 'interpolado';
        });
        pending = [];
    };

    items.forEach((_, position) => {
        if (anchorByPosition.has(position)) {
            const value = anchorByPosition.get(position);
            flush(value);
            values[position] = value;
            sources[position] = 'titulo';
            lastAnchor = value;
        } else {
            pending.push(position);
        }
    });
    flush(null);

    return { mode: 'titulo', values, sources, stats };
}

/**
 * Monta os volumes/capítulos no formato do crawler a partir da lista crua { title, url } em ordem
 * de leitura. Ver docs/providers/novelfull.md pra regra completa e exemplos reais.
 */
function buildChapterVolumes(entries) {
    const parsed = entries.map(entry => ({ ...parseChapterTitle(entry.title), url: entry.url }));

    // Volumes só quando o site realmente os informa ("Book N - " em >= 90% dos títulos, em ordem
    // não decrescente). Capítulo sem prefixo herda o livro anterior (ou o primeiro, se vier antes).
    const withVolume = parsed.filter(p => p.volume !== null);
    let useVolumes = parsed.length > 0 && withVolume.length >= parsed.length * 0.9;
    if (useVolumes) {
        let current = withVolume[0].volume;
        for (const p of parsed) {
            if (p.volume === null) { p.volume = current; continue; }
            if (p.volume < current) { useVolumes = false; break; }
            current = p.volume;
        }
    }

    const groups = new Map();
    for (const p of parsed) {
        const key = useVolumes ? p.volume : null;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(p);
    }

    const notes = [];
    const modes = new Set();
    const data = [];
    for (const [volume, items] of groups) {
        let { mode, values, sources, stats } = indexGroup(items);
        // Trava de segurança: índice tem que ser estritamente crescente dentro do grupo. Se algum
        // caso não previsto quebrar isso, a posição na lista assume em vez de gerar chave repetida.
        const broken = values.some((v, i) => !Number.isFinite(v) || (i > 0 && !(v > values[i - 1])));
        if (broken) {
            mode = 'posicao';
            values = items.map((_, i) => i + 1);
            sources = items.map(() => 'posicao');
        }
        modes.add(mode);
        const label = volume === null ? 'Chapters' : `Book ${volume}`;
        if (mode === 'posicao') {
            notes.push(`${label}: numeração do título incoerente (${stats.numerados}/${stats.total} numerados, ${stats.ancoras} em sequência), índice = posição na lista`);
        } else {
            if (stats.semNumero) notes.push(`${label}: ${stats.semNumero} capítulo(s) sem número no título receberam índice intermediário`);
            if (stats.foraDeSequencia) notes.push(`${label}: ${stats.foraDeSequencia} número(s) repetido(s)/fora de ordem receberam índice intermediário`);
        }
        data.push({
            name: label,
            slug: volume === null ? 'chapters' : `book-${volume}`,
            chapters: items.map((item, i) => ({
                capitulo: `Chapter ${values[i]}`,
                name: item.name,
                url: item.url,
                index: values[i],
                volume,
                indexSource: sources[i],
            })),
        });
    }

    const mode = modes.size === 0 ? 'titulo' : (modes.size === 1 ? [...modes][0] : 'misto');
    return { data, mode, notes, useVolumes };
}

// ---------------------------------------------------------------------------------------------
// Limpeza do corpo do capítulo (ver docs/providers/novelfull.md, seção "Limpeza")
// ---------------------------------------------------------------------------------------------
// Elementos que nunca são texto da história.
const STRUCTURAL_JUNK = [
    'script', 'style', 'noscript', 'iframe', 'ins', 'form', 'button', 'select', 'input', 'textarea',
    'link', 'meta', 'object', 'embed', 'svg', 'canvas', 'video', 'audio',
    '.ads', '.adsbygoogle', '[data-ad-slot]', '[data-aa]', '.fwn-slot-host', '.pubadx-slot',
    '.chapter-nav', '.box-notice', '#chapter_error', '.btn', '[class^="bg-ssp"]',
    '[style*="display:none"]', '[style*="display: none"]', '[style*="visibility:hidden"]', '[style*="visibility: hidden"]',
    '[hidden]', '[aria-hidden="true"]',
].join(', ');

// Brand de agregador escrito com ou sem ofuscação (n0vel.full, nov(e)lfull, ReadReadNovelFullonline):
// entre as letras só pode haver pontuação/dígito, nunca espaço — "a novel full of surprises" não bate.
const brandRegex = (word) => new RegExp(
    word.split('').map(ch => (ch === 'o' ? '[o0ο]' : ch === 'e' ? '[e3ε]' : ch)).join('[^a-z\\s]{0,3}'),
    'i',
);
const AGGREGATOR_BRANDS = ['novelfull', 'novelbin', 'lightnovelpub', 'lightnovelworld', 'freewebnovel', 'novelfire', 'readlightnovel', 'boxnovel', 'mtlnovel', 'novelnext', 'allnovelfull']
    .map(brandRegex);

// Linhas inteiras de lixo (casam o parágrafo todo, depois de cleanText).
const JUNK_LINE_PATTERNS = [
    // Caixa de "report chapter" do .com (visto em 100% dos capítulos do .com).
    /^if you find any errors\s*\(.*\)\s*,?\s*please let us know\s*<?\s*report chapter\s*>?\s*so we can fix it as soon as possible\.?$/i,
    // Aviso de teclado do tema (fica fora do conteúdo hoje, filtro defensivo).
    /^tip:\s*you can use left,\s*right,?\s*a and d keyboard keys to browse between chapters\.?$/i,
    // "*** You are reading on https://ReadReadNovelFullonline.com ***" (visto no .net, TBATE 172).
    /^[\s*~=_\-–—#]*you(?:'re|’re| are)\s+reading\s+(?:this\s+)?(?:\w+\s+)?(?:on|at)\s+\S*\.(?:com|net|org|io|co|me|xyz|online|site|info)\S*[\s*~=_\-–—#!.]*$/i,
    // Marcas d'água clássicas de conteúdo copiado do Webnovel/agregadores.
    /^find authorized novels in webnovel.*$/i,
    /^this chapter (?:is|was) (?:updated|uploaded|upload) by\s+.{1,80}$/i,
    /^(?:read|visit)\s+(?:latest|more|new)?\s*(?:chapters?|novels?)?\s*(?:at|on)\s+\S+\.(?:com|net|org)\b.*$/i,
    // Promo do tradutor (DMWG e afins): Patreon, origem da tradução, contador semanal.
    /^\[?\s*(?:please\s+)?(?:be sure to\s+)?support us (?:in|on|at|via)\b.*\bpatreon\b.*$/i,
    /^this translation (?:originated|originates|is) from\s+.{1,60}$/i,
    /^this is (?:the\s+)?\d+\s*\/\s*\d+\s*chapters?\b.{0,30}$/i,
    /^if a mistake or mistakes were found in this chapter,? feel free to comment below\.?$/i,
    /^certain names? of skills will not be capitalized but italicized\.?$/i,
    /^some terms are subject to change when better suggestions are selected\.?$/i,
];

// Créditos de tradução: só no topo do capítulo (primeiros blocos), nunca no meio da história.
// "Translator: Yunyi Editor: Yunyi", "Translator: Atlas Studios Editor: Atlas Studios", "Edited by Aelryinth".
// Cada crédito exige "Rótulo:" ou "... by" — "Editor Wang nodded" não casa.
const CREDIT_LINE = /^(?:(?:(?:translator|editor|proofreader|translation|editing|tl|ed|pr|tlc)s?\s*[:：]|(?:translated|edited|proofread|tl|ed)\s+by\s*:?)\s*[^.!?"“”:：]{1,60}?\s*){1,4}$/i;
const CREDIT_ZONE = 4;

// Tags HTML que vazaram como TEXTO ("&lt;i&gt;Two silvers?&lt;/i&gt;", visto no .net TBATE 172).
const LEAKED_TAGS = /<\/?(?:i|b|em|strong|u|s|p|br|span)\s*\/?>/gi;

function isJunkLine(text) {
    if (JUNK_LINE_PATTERNS.some(re => re.test(text))) return true;
    if (text.length <= 220) {
        if (AGGREGATOR_BRANDS.some(re => re.test(text))) return true;
        if (/\bpatreon\b/i.test(text) && /\b(support|donat|sponsor|release|chapters?|tier|advance)/i.test(text)) return true;
    }
    return false;
}

const BLOCK_TAGS = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol', 'blockquote', 'section', 'article', 'header', 'footer', 'table', 'tr', 'td', 'th', 'tbody', 'thead', 'pre', 'center', 'hr', 'dl', 'dt', 'dd', 'figure', 'figcaption', 'aside', 'main', 'nav']);

/**
 * Achata o conteúdo em blocos de texto: cada <p>/<div>/<hN>/<br> fecha um bloco; tags inline
 * (strong, em, i, span, a...) não quebram. Funciona tanto pro formato com <p> quanto pra texto
 * solto separado por <br>. Imagens viram bloco próprio.
 */
function extractBlocks($, root) {
    const blocks = [];
    let buffer = '';
    const flush = () => {
        const text = cleanText(buffer.replace(LEAKED_TAGS, ''));
        if (text) blocks.push({ type: 'text', text });
        buffer = '';
    };
    const walk = (node) => {
        $(node).contents().each((_, child) => {
            if (child.type === 'text') {
                buffer += child.data;
            } else if (child.type === 'tag') {
                const tag = child.name.toLowerCase();
                if (tag === 'br') { flush(); return; }
                if (tag === 'img') {
                    flush();
                    const src = $(child).attr('data-src') || $(child).attr('src');
                    if (src && !src.startsWith('data:')) blocks.push({ type: 'img', src });
                    return;
                }
                if (BLOCK_TAGS.has(tag)) { flush(); walk(child); flush(); return; }
                walk(child);
            }
        });
    };
    walk(root);
    flush();
    return blocks;
}

/**
 * Regras CSS da própria página que escondem parágrafos (o .net tem o gancho
 * `.m-read .txt p:nth-last-child(N){position:absolute;left:-9999px}` — hoje com N=0, que não
 * casa nada; se o site passar a usar N>0 esse parágrafo é marca d'água invisível).
 */
function hiddenSelectorsFromStyles($) {
    const selectors = [];
    $('style').each((_, el) => {
        const css = $(el).html() || '';
        const rule = /([^{}]+)\{([^}]*)\}/g;
        let match;
        while ((match = rule.exec(css))) {
            const declarations = match[2].replace(/\s+/g, '').toLowerCase();
            const hides = /display:none|visibility:hidden|left:-\d{3,}|top:-\d{3,}|text-indent:-\d{3,}|font-size:0(?![.\d])|opacity:0(?![.\d])|color:transparent/.test(declarations);
            if (!hides) continue;
            match[1].split(',').map(s => s.trim()).filter(s => /\b(p|div|span)\b/.test(s)).forEach(s => selectors.push(s));
        }
    });
    return selectors;
}

/**
 * Título repetido como 1º parágrafo? Só quando é claramente o título:
 *  - igual (ignorando pontuação/caixa) ao título da lista/página ou ao nome sem "Chapter N"; ou
 *  - começa com "Chapter N"/"Book X, ... Chapter N"/"N " com o MESMO número do capítulo e tem até 200 chars; ou
 *  - termina com o nome do capítulo e começa com marcador de capítulo/livro/número.
 */
const ENDS_LIKE_SENTENCE = /[.!?…"”'’]$/;

function isHeadingBlock(text, { title, name, number }) {
    if (!text || text.length > 200) return false;
    const key = looseKey(text);
    if (!key) return false;
    if (title && key === looseKey(title)) return true;
    // Igual ao nome: só se não parecer frase ("Silence." num capítulo "Silence" é história).
    if (name && key === looseKey(name)) {
        const lastOf = (s) => cleanText(s).slice(-1);
        if (!ENDS_LIKE_SENTENCE.test(text) || lastOf(text) === lastOf(name)) return true;
    }

    const startsWithChapterWord = /^(?:book|volume|vol|chapter|chap|ch)\b/i.test(text);
    const marker = /^(?:(?:book|volume|vol\.?)\s*\d+[^a-z0-9]*(?:[a-z' ’,]+?[,:\-–—]\s*)?)?(?:chapter|chap\.?|ch\.?)?\s*(\d+(?:\.\d+)?)(?!\d)/i.exec(text);
    if (marker && Number.isFinite(number) && parseFloat(marker[1]) === number) {
        // "Chapter 644: Chapter 643: ..." / "Book 2, Growing Up, Chapter 1 – ..." -> título.
        if (startsWithChapterWord) return true;
        // Número solto ("1501 Release That Witch: Side Story (Part 3)"): só curto e sem cara de
        // frase — "3 days later, he woke up." no capítulo 3 é história.
        if (text.length <= 120 && !ENDS_LIKE_SENTENCE.test(text) && !/^\d+(?:\.\d+)?\s*[,%]/.test(text)) return true;
    }
    if (startsWithChapterWord && name && looseKey(name).length >= 4 && key.endsWith(looseKey(name))) return true;
    return false;
}

/**
 * Limpa o conteúdo de um capítulo. Recebe o documento inteiro ($) e o seletor do container.
 * @returns {{ blocks: {type:string,text?:string,src?:string}[], removed: {reason:string,text:string}[] }}
 */
function cleanChapterContent($, container, { title = '', name = '', number = null } = {}) {
    const root = $(container).first();
    const removed = [];
    if (!root.length) return { blocks: [], removed };

    // Parágrafos escondidos por CSS da página (só se a regra não pegar meio capítulo — regra
    // genérica demais é ignorada em vez de apagar a história).
    const totalParagraphs = root.find('p').length;
    for (const selector of hiddenSelectorsFromStyles($)) {
        let matched;
        try { matched = $(selector).filter((_, el) => $(el).closest(root).length > 0); } catch { continue; }
        if (!matched.length || matched.length > Math.max(1, totalParagraphs * 0.2)) continue;
        matched.each((_, el) => removed.push({ reason: 'css-oculto', text: cleanText($(el).text()) }));
        matched.remove();
    }

    root.find(STRUCTURAL_JUNK).remove();
    root.find('*').filter((_, el) => /(?:^|\s)(?:ads?|advert\w*|sponsor\w*)(?:\s|$|-)/i.test($(el).attr('class') || '')).remove();

    let blocks = extractBlocks($, root);

    blocks = blocks.filter((block, i) => {
        if (block.type !== 'text') return true;
        if (isJunkLine(block.text)) { removed.push({ reason: 'marca-dagua', text: block.text }); return false; }
        if (i < CREDIT_ZONE && block.text.length <= 120 && CREDIT_LINE.test(block.text)) {
            removed.push({ reason: 'creditos', text: block.text });
            return false;
        }
        return true;
    });

    // Cabeçalho órfão no fim: o rodapé do tradutor do DMWG é "Note:" + 3 linhas de aviso; sem as
    // linhas (removidas acima), sobra só o "Note:" solto.
    while (blocks.length && blocks[blocks.length - 1].type === 'text'
        && /^(?:notes?|translator'?s? notes?|t\/n|a\/n|tl\s*note)\s*:?$/i.test(blocks[blocks.length - 1].text)
        && removed.some(r => r.reason === 'marca-dagua')) {
        removed.push({ reason: 'cabecalho-orfao', text: blocks.pop().text });
    }

    const firstText = blocks.findIndex(b => b.type === 'text');
    if (firstText !== -1 && firstText < 2 && isHeadingBlock(blocks[firstText].text, { title, name, number })) {
        removed.push({ reason: 'titulo', text: blocks[firstText].text });
        blocks.splice(firstText, 1);
    }

    return { blocks, removed };
}

function blocksToHtml(blocks, baseUrl) {
    return blocks.map(block => {
        if (block.type === 'img') {
            const src = new URL(block.src, baseUrl).href;
            return `<p><img src="${escapeHtml(src)}"></p>`;
        }
        return `<p>${escapeHtml(block.text)}</p>`;
    }).join('');
}

// ---------------------------------------------------------------------------------------------
// Transporte curl (ver NovelFullClassic#httpGet). execFile com array de argumentos: sem shell, e a
// URL é sempre https://<host do provider>/... (normalizeUrl), nunca começa com "-".
// ---------------------------------------------------------------------------------------------
// stdout do curl com -D - : blocos de cabeçalho (um por redirect/100-continue), corpo, e por fim
// "\n<status>" do -w. Separa tudo e fica com os cabeçalhos da última resposta.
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

function curlGet(url, { headers = {}, timeoutMs = 20000 } = {}) {
    // --proto/--proto-redir: só https, inclusive em redirect (nada de file://, ftp:// etc.).
    const args = ['-sS', '-L', '--max-redirs', '5', '--proto', '=https', '--proto-redir', '=https', '--compressed',
        '--max-time', String(Math.ceil(timeoutMs / 1000)), '-D', '-', '-w', '\n%{http_code}'];
    for (const [key, value] of Object.entries(headers)) args.push('-H', `${key}: ${value}`);
    args.push(url);
    return new Promise((resolve, reject) => {
        execFile('curl', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs + 5000 }, (error, stdout, stderr) => {
            if (error && error.code === 'ENOENT') {
                const missing = new Error('curl não encontrado');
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

// ---------------------------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------------------------
class NovelFullClassic extends BaseProvider {
    /**
     * @param {string} name
     * @param {string} baseUrl sem barra no fim
     * @param {object} [options]
     */
    constructor(name, baseUrl, options = {}) {
        super(name, baseUrl, 'novel');
        this.host = new URL(baseUrl).hostname;
        this.requestTimeoutMs = options.requestTimeoutMs ?? 20000;
        this.limiter = new RequestLimiter({
            concurrency: options.concurrency ?? 2,
            minIntervalMs: options.minIntervalMs ?? 400,
        });
        this.searchMaxPages = options.searchMaxPages ?? 3;
        this.latestPages = options.latestPages ?? 1;
        this.chaptersPerPage = options.chaptersPerPage ?? 50;
        // 'curl' (padrão, ver httpGet) ou 'axios'.
        this.transport = options.transport ?? 'curl';
    }

    // ----------------------------------------------------------------- HTTP
    /**
     * GET cru pelo transporte configurado. Devolve { status, headers, data } sem lançar por status.
     * Transporte padrão = curl: o Cloudflare dos dois domínios responde "Just a moment..." (403,
     * cf-mitigated: challenge) pros clientes TLS do Node (axios e http2 nativo — testado em
     * 2026-12-18, inclusive com cifras/ALPN ajustados), mas deixa passar o curl do sistema. Ainda é
     * HTTP puro (sem navegador); sem curl instalado cai pro axios (e o desafio vira erro claro).
     */
    async httpGet(url, headers) {
        if (this.transport === 'curl') {
            try {
                return await curlGet(url, { headers, timeoutMs: this.requestTimeoutMs });
            } catch (error) {
                if (error.code !== 'ENOCURL') throw error;
                console.warn(`[${this.name}] curl não encontrado no sistema; usando axios (o Cloudflare deve bloquear)`);
                this.transport = 'axios';
            }
        }
        const response = await axios.get(url, {
            headers,
            timeout: this.requestTimeoutMs,
            responseType: 'text',
            transformResponse: [data => data],
            maxRedirects: 5,
            validateStatus: () => true,
        });
        return { status: response.status, headers: response.headers, data: response.data };
    }

    // Retry só em erro de rede/5xx (backoff 1s, 2s) e 429 (Retry-After, até 60s, 3 vezes);
    // 403/404/desafio do Cloudflare não adianta repetir.
    async fetchText(url, { headers = {} } = {}) {
        const requestHeaders = { ...DEFAULT_HEADERS, Referer: `${this.baseUrl}/`, ...headers };
        const maxAttempts = 4;
        for (let attempt = 1; ; attempt++) {
            let response;
            try {
                response = await this.limiter.schedule(() => this.httpGet(url, requestHeaders));
            } catch (error) {
                if (attempt < 3) {
                    await sleep(1000 * 2 ** (attempt - 1));
                    continue;
                }
                throw new Error(`Falha de rede ao acessar "${url}": ${error.message}`);
            }
            const { status } = response;
            const body = typeof response.data === 'string' ? response.data : String(response.data ?? '');
            if (this.isChallenge(status, response.headers || {}, body)) throw this.challengeError(url);
            if (status >= 200 && status < 300) return body;
            if (status === 429 && attempt < maxAttempts) {
                const retryAfter = Number(response.headers?.['retry-after']);
                const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 60000) : 5000 * attempt;
                await sleep(waitMs);
                continue;
            }
            if (status >= 500 && attempt < 3) {
                await sleep(1000 * 2 ** (attempt - 1));
                continue;
            }
            if (status === 404) throw new Error(`Página não encontrada (404) em "${url}"`);
            throw new Error(`O site respondeu ${status} em "${url}"`);
        }
    }

    isChallenge(status, headers = {}, body = '') {
        if (headers['cf-mitigated'] === 'challenge') return true;
        if (status === 403 || status === 503) {
            return /just a moment|cf-chl|challenge-platform|attention required/i.test(body.slice(0, 5000));
        }
        return false;
    }

    challengeError(url) {
        const error = new Error(`Bloqueado pelo Cloudflare (desafio anti-bot) em "${url}" via ${this.transport} — o site exige navegador para este cliente`);
        error.isChallenge = true;
        return error;
    }

    async fetchDom(url) {
        return cheerio.load(await this.fetchText(url));
    }

    // ----------------------------------------------------------------- URLs
    /**
     * Normaliza qualquer variação aceitável (com/sem www, http, barra final, ?page=, #hash, só o
     * caminho) para https://<host do provider>/<caminho>. URL de outro domínio vira erro claro.
     */
    normalizeUrl(input) {
        let raw = String(input ?? '').trim();
        if (!raw) throw new Error('URL vazia');
        if (!/^[a-z]+:\/\//i.test(raw) && !raw.startsWith('/')) {
            raw = /^(?:www\.)?[a-z0-9-]+\.[a-z]{2,}(?:\/|$)/i.test(raw) ? `https://${raw}` : `/${raw}`;
        }
        const parsed = new URL(raw, this.baseUrl);
        const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
        if (host !== this.host) {
            throw new Error(`URL "${input}" não pertence a ${this.host} (provider ${this.name})`);
        }
        let path = parsed.pathname.replace(/\/{2,}/g, '/');
        if (path.length > 1) path = path.replace(/\/+$/, '');
        return `${this.baseUrl}${path}`;
    }

    // URL da obra a partir da URL da obra OU de um capítulo (/slug/chapter-x.html -> /slug.html).
    novelUrlFrom(input) {
        const url = this.normalizeUrl(input);
        const segments = new URL(url).pathname.split('/').filter(Boolean);
        if (segments.length === 0) throw new Error(`URL de obra inválida: "${input}"`);
        if (segments.length >= 2) return `${this.baseUrl}/${segments[0].replace(/\.html$/, '')}.html`;
        return segments[0].endsWith('.html') ? url : `${url}.html`;
    }

    absolute(url) {
        if (!url) return null;
        try { return new URL(url, this.baseUrl).href; } catch { return null; }
    }

    // ----------------------------------------------------------------- Listagens (tema clássico .com)
    /**
     * Lista de obras do tema clássico: busca, latest-release, completed, hot, genre.
     * Linha: .list-truyen .row > h3.truyen-title a, img.cover, span.author, .text-info a .chapter-text.
     */
    parseNovelList($) {
        const results = [];
        $('.list-truyen .row').each((_, row) => {
            const $row = $(row);
            const link = $row.find('h3.truyen-title a, .truyen-title a').first();
            const href = link.attr('href');
            if (!href) return;
            const chapterText = cleanText($row.find('.text-info a .chapter-text, .text-info a').first().text());
            const author = cleanText($row.find('span.author').text());
            results.push({
                url: this.absolute(href),
                title: cleanText(link.attr('title') || link.text()),
                imageUrl: this.absolute($row.find('img.cover').attr('data-src') || $row.find('img.cover').attr('src')),
                chapter: chapterText || null,
                ...(author ? { author } : {}),
                ...($row.find('.label-full').length ? { status: 'Completed' } : {}),
            });
        });
        return results;
    }

    lastPageFromPagination($) {
        let last = 1;
        $('ul.pagination a[href]').each((_, a) => {
            const match = /[?&]page=(\d+)/.exec($(a).attr('href'));
            if (match) last = Math.max(last, Number(match[1]));
        });
        return last;
    }

    async fetchListing(path, maxPages) {
        const results = [];
        const seen = new Set();
        for (let page = 1; page <= maxPages; page++) {
            const separator = path.includes('?') ? '&' : '?';
            const url = `${this.baseUrl}${path}${page > 1 ? `${separator}page=${page}` : ''}`;
            const $ = await this.fetchDom(url);
            const items = this.parseNovelList($);
            items.forEach(item => { if (!seen.has(item.url)) { seen.add(item.url); results.push(item); } });
            if (items.length === 0 || page >= this.lastPageFromPagination($)) break;
        }
        return results;
    }

    // ----------------------------------------------------------------- Rotas
    async searchNovel(query) {
        const q = cleanText(query);
        // Busca vazia no site devolve zero resultados; "listar sem filtro" = últimas atualizações.
        if (!q) return this.fetchListing('/latest-release-novel', this.latestPages);
        return this.fetchListing(`/search?keyword=${encodeURIComponent(q)}`, this.searchMaxPages);
    }

    async getLatestReleases() {
        const items = await this.fetchListing('/latest-release-novel', this.latestPages);
        return items.map(({ url, title, chapter, imageUrl }) => ({ url, title, chapter, imageUrl }));
    }

    async readNovelInfo(novelUrl) {
        const url = this.novelUrlFrom(novelUrl);
        const $ = await this.fetchDom(url);
        const info = this.parseNovelPage($, url);
        if (!info.title) throw new Error(`Página da obra não reconhecida em "${url}"`);

        const { entries, method, notes: listNotes } = await this.fetchChapterEntries($, url, info);
        const { data, mode, notes } = buildChapterVolumes(entries);
        const total = data.reduce((sum, volume) => sum + volume.chapters.length, 0);

        return {
            title: info.title,
            coverUrl: info.coverUrl,
            author: info.authors,
            titles: [...new Set([info.title, ...info.altNames].filter(Boolean))],
            genres: info.genres,
            synopsis: info.synopsis,
            status: info.status,
            chapters: total,
            volumes: data.length,
            data,
            // Extras (diagnóstico): de onde veio a lista e como o índice foi decidido.
            novelId: info.novelId,
            source: info.source || null,
            rating: info.rating ?? null,
            indexMode: mode,
            chapterListMethod: method,
            notes: [...listNotes, ...notes],
        };
    }

    async downloadChapterBody(url, processImage = false) {
        const chapterUrl = this.normalizeUrl(url);
        const $ = await this.fetchDom(chapterUrl);
        const container = $('#chapter-content');
        if (!container.length) {
            throw new Error(`Conteúdo do capítulo não encontrado em "${chapterUrl}" (sem #chapter-content)`);
        }
        const pageTitle = this.chapterTitleFromPage($);
        const { number, name } = parseChapterTitle(pageTitle);
        const { blocks } = cleanChapterContent($, container, { title: pageTitle, name, number });
        if (!blocks.some(b => b.type === 'text')) {
            throw new Error(`Capítulo vazio depois da limpeza em "${chapterUrl}"`);
        }

        let html = blocksToHtml(blocks, chapterUrl);
        if (processImage) html = await this.processImagesInContent(html);
        return { content: html.replace(/"/g, "'").replace(/\n/g, '') };
    }

    // ----------------------------------------------------------------- Página da obra (.com)
    parseNovelPage($, url) {
        const infoRows = {};
        $('.info-holder .info > div, .info > div').each((_, div) => {
            const label = cleanText($(div).find('h3').first().text()).replace(/:$/, '').toLowerCase();
            if (!label || infoRows[label]) return;
            const links = $(div).find('a').map((__, a) => cleanText($(a).text())).get().filter(Boolean);
            const clone = $(div).clone();
            clone.find('h3').remove();
            infoRows[label] = { links, text: cleanText(clone.text()) };
        });
        const listOf = (label) => {
            const row = infoRows[label];
            if (!row) return [];
            const values = row.links.length ? row.links : row.text.split(',').map(cleanText);
            return values.filter(v => v && !/^n\/?a$/i.test(v));
        };

        const coverSrc = $('.info-holder .book img').attr('src') || $('meta[name="image"]').attr('content') || $('meta[property="og:image"]').attr('content');
        const statusText = listOf('status')[0] || null;

        return {
            title: cleanText($('.col-info-desc h3.title').first().text() || $('.books .title').first().text() || $('h3.title').first().text()),
            coverUrl: this.absolute(coverSrc),
            authors: listOf('author'),
            altNames: listOf('alternative names'),
            genres: listOf('genre'),
            source: listOf('source')[0] || null,
            status: this.normalizeStatus(statusText),
            rating: Number($('#rateVal').attr('value')) || null,
            synopsis: this.synopsisFrom($, $('.desc-text').first()),
            novelId: $('#rating[data-novel-id]').attr('data-novel-id') || $('[data-novel-id]').first().attr('data-novel-id') || null,
            lastPage: this.lastPageFromPagination($),
            url,
        };
    }

    normalizeStatus(text) {
        if (!text) return null;
        if (/complete|full|end/i.test(text)) return 'Completed';
        if (/on\s*going|updating/i.test(text)) return 'Ongoing';
        return cleanText(text);
    }

    // Sinopse em texto puro, parágrafos separados por linha em branco (mesmo formato do mvlempyr).
    synopsisFrom($, element) {
        if (!element || !element.length) return '';
        const clone = element.clone();
        clone.find('script, style, .showmore, a.btn').remove();
        const blocks = extractBlocks($, clone).filter(b => b.type === 'text').map(b => b.text);
        return blocks.join('\n\n');
    }

    // ----------------------------------------------------------------- Lista de capítulos (.com)
    parseChapterListPage($) {
        return $('#list-chapter ul.list-chapter li a').map((_, a) => ({
            title: cleanText($(a).attr('title') || $(a).text()),
            url: this.absolute($(a).attr('href')),
        })).get().filter(entry => entry.url);
    }

    parseChapterOptions(html) {
        const $ = cheerio.load(html);
        return $('option[value]').map((_, option) => ({
            title: cleanText($(option).text()),
            url: this.absolute($(option).attr('value')),
        })).get().filter(entry => entry.url && /\.html$/.test(new URL(entry.url).pathname));
    }

    /**
     * .com: a página da obra mostra 50 capítulos por página (?page=N), mas o endpoint
     * /ajax-chapter-option?novelId=<id> (o mesmo do seletor de capítulos do leitor) devolve a lista
     * inteira em 1 request, na ordem de leitura. Só é aceito se bater com a página 1 que já temos
     * e com a contagem que a paginação implica; senão cai pra paginação.
     */
    async fetchChapterEntries($, novelUrl, info) {
        const firstPage = this.parseChapterListPage($);
        const notes = [];
        // novelId vem do HTML (dado não confiável): só entra na URL se for número.
        if (info.novelId && /^\d+$/.test(String(info.novelId))) {
            try {
                const html = await this.fetchText(`${this.baseUrl}/ajax-chapter-option?novelId=${info.novelId}`, {
                    headers: { 'X-Requested-With': 'XMLHttpRequest', Referer: novelUrl },
                });
                const options = this.parseChapterOptions(html);
                const check = this.checkCompleteList(options, firstPage, info.lastPage);
                if (check.ok) return { entries: options, method: 'ajax-chapter-option', notes };
                notes.push(`ajax-chapter-option descartado: ${check.reason}`);
            } catch (error) {
                notes.push(`ajax-chapter-option falhou: ${error.message}`);
            }
        }
        const entries = await this.fetchPaginatedEntries(novelUrl, firstPage, info.lastPage);
        return { entries, method: 'paginacao', notes };
    }

    checkCompleteList(options, firstPage, lastPage) {
        if (options.length === 0) return { ok: firstPage.length === 0, reason: 'lista vazia' };
        const prefixOk = firstPage.every((entry, i) => options[i] && options[i].url === entry.url);
        if (!prefixOk) return { ok: false, reason: 'ordem/URLs diferentes da página 1' };
        const per = this.chaptersPerPage;
        const min = (lastPage - 1) * per + 1;
        const max = lastPage * per;
        if (options.length < min || options.length > max) {
            return { ok: false, reason: `${options.length} capítulos, paginação indica ${min}-${max}` };
        }
        return { ok: true };
    }

    pageUrl(novelUrl, page) {
        return `${novelUrl}?page=${page}`;
    }

    // Páginas 2..N com o limitador (concorrência 2, intervalo mínimo); desduplica por URL mantendo
    // a primeira ocorrência (se sair capítulo novo no meio, nada escorrega pra trás: a lista é crescente).
    async fetchPaginatedEntries(novelUrl, firstPage, lastPage) {
        const pages = [];
        for (let page = 2; page <= lastPage; page++) pages.push(page);
        const results = await Promise.all(pages.map(page =>
            this.fetchDom(this.pageUrl(novelUrl, page)).then($ => this.parseChapterListPage($))));
        const seen = new Set();
        const entries = [];
        [firstPage, ...results].flat().forEach(entry => {
            if (seen.has(entry.url)) return;
            seen.add(entry.url);
            entries.push(entry);
        });
        return entries;
    }

    // ----------------------------------------------------------------- Página do capítulo (.com)
    chapterTitleFromPage($) {
        const link = $('a.chapter-title').first();
        return cleanText(link.attr('title') || link.text() || $('.chapter-title').first().text());
    }
}

module.exports = NovelFullClassic;
module.exports.helpers = {
    cleanText,
    parseChapterTitle,
    anchorPositions,
    interpolate,
    indexGroup,
    buildChapterVolumes,
    extractBlocks,
    cleanChapterContent,
    hiddenSelectorsFromStyles,
    isHeadingBlock,
    isJunkLine,
    blocksToHtml,
    RequestLimiter,
    DEFAULT_HEADERS,
    parseCurlOutput,
};
