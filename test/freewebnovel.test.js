// Uso: node test/freewebnovel.test.js          (offline, só fixtures de test/fixtures/freewebnovel)
//      node test/freewebnovel.test.js --live   (offline + ~8 requests reais via curl, espaçados 1 s)
// Fixtures: páginas reais do freewebnovel.com (20/12/2026) aparadas (poucos parágrafos/itens).
// As respostas do ?ajax=chapters dos testes são montadas com itens <li> REAIS fatiados em páginas
// de 3 (o site usa 200), pra exercitar a paginação sem fixture gigante.
require('module-alias/register');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const cheerio = require('cheerio');
const provider = require('../src/source/en/freewebnovel');

const FIX = path.join(__dirname, 'fixtures', 'freewebnovel');
const fixture = (name) => fs.readFileSync(path.join(FIX, name), 'utf8');
const json = (name) => JSON.parse(fixture(name));
const LIVE = process.argv.includes('--live');

const SERIES = 'https://freewebnovel.com/novel/the-return-of-the-iron-blood-sword-hound';
const realHttpGet = provider.httpGet.bind(provider);
const calls = [];

// Troca o transporte (curl) por um roteador de fixtures; URL desconhecida = falha (garante offline).
// reply: string (200), {status, data, headers} ou função (url, headers) -> um dos dois.
function stub(routes) {
    provider.minIntervalMs = 0;
    provider.searchIntervalMs = 0;
    provider.httpGet = async (url, headers) => {
        calls.push({ url, headers });
        for (const [pattern, reply] of routes) {
            if (pattern instanceof RegExp ? pattern.test(url) : url === pattern) {
                const value = typeof reply === 'function' ? reply(url, headers) : reply;
                return typeof value === 'string' ? { status: 200, headers: {}, data: value } : value;
            }
        }
        throw new Error(`teste offline: request inesperado ${url}`);
    };
}

// Resposta do ?ajax=chapters no formato real {code, html, page, pageSize, totalPage, totalChapters}.
function ajaxPage(lis, page, pageSize, totalChapters) {
    return JSON.stringify({
        code: 200,
        html: lis.slice((page - 1) * pageSize, page * pageSize).join(''),
        page,
        pageSize,
        totalPage: Math.ceil(totalChapters / pageSize),
        totalChapters,
    });
}

const paragraphsOf = (html) => {
    const $ = cheerio.load(html, null, false);
    return $('p').map((_, el) => $(el).text()).get();
};

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ------------------------------------------------------------------ carga do módulo
test('módulo carrega sem rede e registra nome/baseUrl', () => {
    assert.strictEqual(provider.name, 'freewebnovel');
    assert.strictEqual(provider.baseUrl, 'https://freewebnovel.com');
    assert.strictEqual(provider.getType(), 'novel');
    assert.strictEqual(calls.length, 0);
});

// ------------------------------------------------------------------ URLs
test('normalização de URL (www, http, sem esquema, query, hash, barra final)', () => {
    for (const input of [
        SERIES,
        'http://www.freewebnovel.com/novel/the-return-of-the-iron-blood-sword-hound/',
        'freewebnovel.com/novel/the-return-of-the-iron-blood-sword-hound?page=2#list',
        'https://WWW.FreeWebNovel.com/novel/the-return-of-the-iron-blood-sword-hound',
        '/novel/the-return-of-the-iron-blood-sword-hound',
    ]) assert.strictEqual(provider.normalizeUrl(input), SERIES, input);
    assert.strictEqual(provider.seriesUrlFrom(`${SERIES}/chapter-66`), SERIES);
    assert.strictEqual(provider.chapterUrlFrom('www.freewebnovel.com/novel/the-return-of-the-iron-blood-sword-hound/chapter-66/?x=1'), `${SERIES}/chapter-66`);
    assert.strictEqual(provider.chapterNumberFromUrl(`${SERIES}/chapter-493`), 493);
    assert(Number.isNaN(provider.chapterNumberFromUrl(`${SERIES}/side-story-1`)));
    assert.throws(() => provider.normalizeUrl('https://example.com/novel/x'), /não é do freewebnovel\.com/);
    assert.throws(() => provider.normalizeUrl('https://freewebnovel.com.evil.io/novel/x'), /não é do freewebnovel\.com/);
    assert.throws(() => provider.chapterUrlFrom(SERIES), /URL de capítulo inválida/);
    assert.throws(() => provider.seriesUrlFrom('https://freewebnovel.com/sort/latest-release'), /URL de obra inválida/);
});

// ------------------------------------------------------------------ página da obra
test('página da obra: ficha completa', () => {
    const info = provider.parseNovelPage(fixture('novel-sword-hound.html'), SERIES);
    assert.strictEqual(info.title, 'The Return of the Iron-blood Sword Hound');
    assert.deepStrictEqual(info.titles, [
        'The Return of the Iron-blood Sword Hound',
        '철혈검가 사냥개의 회귀',
        'Revenge of the Iron-Blooded Sword Hound',
        "Revenge of the Sword Clan's Hound",
    ]);
    assert.deepStrictEqual(info.author, ['Regobal Basso', '레고밟았어']);
    assert.deepStrictEqual(info.genres, ['Action', 'Adventure', 'Fantasy', 'Harem', 'Romance', 'School Life', 'Mystery', 'Tragedy']);
    assert.strictEqual(info.status, 'Completed');
    assert.strictEqual(info.source, 'Globurn');
    assert.strictEqual(info.language, 'Korean Novel');
    assert.strictEqual(info.nationality, 'Korean');
    assert.strictEqual(info.coverUrl, 'https://freewebnovel.com/files/article/image/3/3976/3976s.jpg');
    assert.strictEqual(info.articleId, '3976');
    assert.strictEqual(info.declaredChapters, 493);
    assert.strictEqual(info.listTotalPages, 13);
    assert.strictEqual(info.synopsis.split('\n\n').length, 5);
    assert(info.synopsis.startsWith('He was the hunting hound of the Baskerville family.'));
    assert.strictEqual(info.firstPageItems.length, 5);
});

test('página sem ficha HTML usa o JSON-LD', () => {
    const $ = cheerio.load(fixture('novel-sword-hound.html'));
    $('h1.tit, .m-imgtxt .txt .item, .m-desc').remove();
    $('meta[property="og:image"]').remove();
    const info = provider.parseNovelPage($.html(), SERIES);
    assert.strictEqual(info.title, 'The Return of the Iron-blood Sword Hound');
    assert(info.author.length >= 1);
    assert(info.genres.length >= 1);
    assert(info.synopsis.length > 20);
});

// ------------------------------------------------------------------ lista de capítulos
test('readNovelInfo: paginação do ?ajax, formato mvlempyr, index = número da URL', async () => {
    const lis = json('ajax-chapters-items.json').items; // caps 201..207 reais
    stub([
        [SERIES, fixture('novel-sword-hound.html')],
        [/\?ajax=chapters&page=(\d+)&pageSize=3$/, (url) => ajaxPage(lis, Number(/page=(\d+)/.exec(url)[1]), 3, lis.length)],
    ]);
    provider.chapterPageSize = 3;
    calls.length = 0;
    try {
        const info = await provider.readNovelInfo('http://www.freewebnovel.com/novel/the-return-of-the-iron-blood-sword-hound/chapter-9?x=1');
        assert.deepStrictEqual(calls.map(c => c.url), [
            SERIES,
            `${SERIES}?ajax=chapters&page=1&pageSize=3`,
            `${SERIES}?ajax=chapters&page=2&pageSize=3`,
            `${SERIES}?ajax=chapters&page=3&pageSize=3`,
        ]);
        assert.strictEqual(calls[1].headers['X-Requested-With'], 'XMLHttpRequest');
        assert.strictEqual(calls[1].headers.Referer, SERIES);
        assert.strictEqual(info.title, 'The Return of the Iron-blood Sword Hound');
        assert.strictEqual(info.chapters, 7);
        assert.strictEqual(info.volumes, 1);
        assert.strictEqual(info.siteChapterTotal, 7);
        assert.strictEqual(info.siteDeclaredChapters, 493);
        assert.strictEqual(info.chapterListVia, 'ajax');
        assert.strictEqual(info.nationality, 'Korean');
        const list = info.data[0].chapters;
        assert.deepStrictEqual(list.map(c => c.index), [201, 202, 203, 204, 205, 206, 207]);
        assert.deepStrictEqual(list[0], {
            capitulo: 'Chapter 201',
            name: 'Mixed Bath (1)',
            url: `${SERIES}/chapter-201`,
            index: 201,
            volume: null,
        });
        assert.strictEqual(list[3].name, 'Festival Night (1)');
        assert.deepStrictEqual(Object.keys(info).slice(0, 10), ['title', 'coverUrl', 'author', 'titles', 'genres', 'synopsis', 'status', 'chapters', 'volumes', 'data']);
    } finally {
        provider.chapterPageSize = 200;
    }
});

test('?ajax quebrado (HTML no lugar de JSON) cai pras páginas ?page=N', async () => {
    const html = fixture('novel-sword-hound.html').replace('data-total-page="13"', 'data-total-page="2"');
    stub([
        [SERIES, html],
        [/\?ajax=chapters/, '<html><body>Not JSON</body></html>'],
        [`${SERIES}?page=2`, fixture('novel-sword-hound-page2.html')],
    ]);
    calls.length = 0;
    const warn = console.warn;
    console.warn = () => {};
    try {
        const info = await provider.readNovelInfo(SERIES);
        assert.strictEqual(info.chapterListVia, 'html');
        const list = info.data[0].chapters;
        assert.deepStrictEqual(list.map(c => c.index), [1, 2, 3, 4, 5, 41, 42, 43]);
        assert.strictEqual(list[5].name, 'Morg’s United Front (2)');
        assert.strictEqual(list[7].name, 'The Fiancée (1)');
        assert.strictEqual(info.siteChapterTotal, 493);
    } finally {
        console.warn = warn;
    }
});

test('lista: duplicado, URL fora do padrão, ordem por número', () => {
    const { chapters, skipped } = provider.buildChapterList([
        { href: '/novel/x/chapter-3', title: 'Chapter 3: C' },
        { href: '/novel/x/chapter-1', title: 'Chapter 1: Chapter 1: A' },
        { href: '/novel/x/chapter-1', title: 'Chapter 1: A (mesma URL)' },
        { href: '/novel/x/chapter-2?dup=1', title: 'Chapter 2: B' },
        { href: '/novel/x/chapter-2/', title: 'Chapter 2: B' },
        { href: '/novel/x/side-story-1', title: 'Side Story 1' },
        { href: 'https://example.com/novel/x/chapter-4', title: 'Chapter 4' },
        { href: '/novel/y/chapter-3', title: 'Chapter 3: outra obra, mesmo número' },
    ]);
    assert.deepStrictEqual(chapters.map(c => [c.index, c.name]), [[1, 'A'], [2, 'B'], [3, 'C']]);
    assert.deepStrictEqual(skipped.map(s => s.motivo), [
        'sem número de capítulo na URL',
        'url fora do padrão do site',
        'número 3 repetido (mantido https://freewebnovel.com/novel/x/chapter-3)',
    ]);
});

test('nomes de capítulo: prefixos repetidos e sufixos', () => {
    const cases = [
        ['Chapter 1: Hellhound (1)', 1, 'Hellhound (1)'],
        ['Chapter 1: Chapter 1: Lucky', 1, 'Lucky'],
        ['Chapter 1862: Chapter 1857: Rain', 1862, 'Rain'],
        ['Chapter 1 - 1 Lucky转运', 1, 'Lucky转运'],
        ['Chapter 493: The Day After the Apocalypse (2) [END] ', 493, 'The Day After the Apocalypse (2) [END]'],
        ['Chapter 5', 5, 'Chapter 5'],
        ['Chapter 7: 5 Years Later', 7, '5 Years Later'],
        ['Chapter 12: Big News【Seeking monthly tickets】', 12, 'Big News'],
        ['', 9, 'Chapter 9'],
    ];
    for (const [raw, index, expected] of cases) assert.strictEqual(provider.cleanChapterName(raw, index), expected, raw);
});

// ------------------------------------------------------------------ capítulo
test('capítulo: tira o <h4>, anúncio e scripts; mantém o texto', async () => {
    const url = `${SERIES}/chapter-1`;
    stub([[url, fixture('chapter-sword-hound-1.html')]]);
    calls.length = 0;
    const { content } = await provider.downloadChapterBody('freewebnovel.com/novel/the-return-of-the-iron-blood-sword-hound/chapter-1');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].headers.Referer, SERIES);
    const ps = paragraphsOf(content);
    assert.strictEqual(ps.length, 7);
    assert.strictEqual(ps[0], 'The years of bloodshed had finally ended');
    assert.strictEqual(ps[6], "It was an answer that would make Hugo's mouth turn into a grin.");
    assert(!/Hellhound|pubadx|script|<div|bg-ssp/i.test(content));
    assert(!/["\n]/.test(content), 'aspas duplas viram simples e sem quebra de linha');
    assert(/^(?:<p>[^<]+<\/p>)+$/.test(content));
});

test('capítulo: recado do autor e cerca ``` saem; fala com aspas fica', () => {
    const html = fixture('chapter-rebirth-famine-1.html');
    assert(html.includes('seeking favorites!') && html.includes('```'));
    const ps = paragraphsOf(provider.extractChapterContent(html));
    assert.strictEqual(ps.length, 6);
    assert(!ps.some(t => /seeking favorites|```/.test(t)));
    assert(ps.some(t => t.startsWith('Muttering softly, "I\'m not really possessed')));
});

test('capítulo final: nota "tl/n" e cabeçalhos de Side Story são texto e ficam', () => {
    const ps = paragraphsOf(provider.extractChapterContent(fixture('chapter-sword-hound-493.html')));
    assert.strictEqual(ps[0], 'The year BE 1,020 on the Continental Calendar.');
    assert(ps.includes('tl/n: 完 (finish)'));
    assert.strictEqual(ps.filter(t => t === 'Side Story Chapter 1').length, 2);
});

test('limpeza: marca d\'água do site, link solto e créditos; história longa nunca sai', () => {
    const story = 'He said the free web novel he read yesterday was boring, and then he kept walking along the road for a long, long time, thinking about everything that had happened since the war, the dead, the living, the debts nobody would ever pay back, and the hound who never forgot a single face among them.';
    const { paragraphs } = provider.cleanChapterHtml([
        '<p>Chapter 9: The Hound</p>',
        '<p>Translator: Someone  Editor: Other</p>',
        '<p>First line.</p>',
        '<p>Visit freewebnovel.com for the best novel reading experience.</p>',
        '<p>The source of this content is f r e e w e b n o v e l</p>',
        '<p>https://freewebnovel.com/novel/x</p>',
        `<p>${story}</p>`,
        '<p><em>Italic</em> stays <b>bold</b>.</p>',
        '<p>   </p>',
        '<p>Last line.</p>',
    ].join(''));
    assert.deepStrictEqual(paragraphs, ['First line.', story, 'Italic stays bold.', 'Last line.']);
    // parágrafo > 300 chars nunca sai, nem citando o site
    const long = `${story} Later he found freewebnovel.com written on the wall of the old inn.`;
    assert(long.length > 300);
    assert.deepStrictEqual(provider.cleanChapterHtml(`<p>${long}</p><p>Free Web Novel . com</p>`).paragraphs, [long]);
    const { html } = provider.cleanChapterHtml('<p><em>Italic</em> stays <b>bold</b>.</p>');
    assert.strictEqual(html, '<p><em>Italic</em> stays <b>bold</b>.</p>');
});

test('capítulo sem #article ou vazio = erro claro (nunca devolve vazio)', () => {
    assert.throws(() => provider.extractChapterContent('<html><body><p>x</p></body></html>', 'u'), /conteúdo do capítulo não encontrado/);
    assert.throws(() => provider.extractChapterContent('<div id="article"><h4>Chapter 1</h4><div class="reader-ad-skip"><script>x</script></div></div>', 'u'), /conteúdo do capítulo vazio/);
});

// ------------------------------------------------------------------ busca e lançamentos
test('busca: GET /search?keyword=, cartões .li-row', async () => {
    stub([['https://freewebnovel.com/search?keyword=sword%20hound', fixture('search-sword-hound.html')]]);
    calls.length = 0;
    const results = await provider.searchNovel('  sword hound ');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(results.length, 2);
    assert.deepStrictEqual(results[0], {
        url: SERIES,
        title: 'The Return of the Iron-blood Sword Hound',
        imageUrl: 'https://freewebnovel.com/files/article/image/3/3976/3976s.jpg',
        chapter: 'Chapter 493',
        status: 'Completed',
        language: 'Korean Novel',
    });
    assert.strictEqual(results[1].url, 'https://freewebnovel.com/novel/the-reincarnated-sword-hound-of-the-strongest-sword-clan');
    assert.strictEqual(results[1].status, null);
});

test('busca sem resultado = lista vazia; busca vazia = lançamentos', async () => {
    stub([
        [/\/search\?keyword=/, '<html><body><div class="ul-list1"></div></body></html>'],
        ['https://freewebnovel.com/sort/latest-release', fixture('latest-release.html')],
    ]);
    assert.deepStrictEqual(await provider.searchNovel('zzzz nada'), []);
    assert.strictEqual((await provider.searchNovel('')).length, 3);
});

test('busca respeita o intervalo do site (ss_search_delay = 3 s)', async () => {
    stub([[/\/search\?keyword=/, fixture('search-sword-hound.html')]]);
    provider.searchIntervalMs = 300;
    provider.nextSearchSlot = 0;
    const start = Date.now();
    await provider.searchNovel('a');
    await provider.searchNovel('b');
    assert(Date.now() - start >= 280, 'a 2ª busca tem que esperar o intervalo');
    provider.searchIntervalMs = 0;
});

test('lançamentos: /sort/latest-release', async () => {
    stub([['https://freewebnovel.com/sort/latest-release', fixture('latest-release.html')]]);
    const latest = await provider.getLatestReleases();
    assert.strictEqual(latest.length, 3);
    assert.deepStrictEqual(latest[0], {
        url: 'https://freewebnovel.com/novel/transmigrated-as-the-obsessive-emperors-white-moonlight',
        title: "Transmigrated as the Obsessive Emperor's White Moonlight",
        chapter: 'Chapter 306',
        imageUrl: 'https://freewebnovel.com/files/article/image/16/16157/16157s.jpg',
    });
});

test('lançamentos sem .li-row = erro de layout', async () => {
    stub([['https://freewebnovel.com/sort/latest-release', '<html><body>vazio</body></html>']]);
    const error = console.error;
    console.error = () => {};
    try {
        await assert.rejects(provider.getLatestReleases(), /layout mudou/);
    } finally {
        console.error = error;
    }
});

// ------------------------------------------------------------------ HTTP
test('desafio do Cloudflare e 404 param na hora (sem nova tentativa)', async () => {
    const error = console.error;
    console.error = () => {};
    try {
        stub([[/./, { status: 403, headers: { 'cf-mitigated': 'challenge' }, data: '<title>Just a moment...</title>' }]]);
        calls.length = 0;
        await assert.rejects(provider.getLatestReleases(), /desafio do Cloudflare/);
        assert.strictEqual(calls.length, 1);
        stub([[/./, { status: 404, headers: {}, data: 'nope' }]]);
        calls.length = 0;
        await assert.rejects(provider.readNovelInfo(SERIES), /404/);
        assert.strictEqual(calls.length, 1);
        // desafio na lista ?ajax NÃO cai pra reserva HTML (seria mais request bloqueado)
        stub([
            [SERIES, fixture('novel-sword-hound.html')],
            [/\?ajax=/, { status: 403, headers: {}, data: '<title>Just a moment...</title>' }],
        ]);
        calls.length = 0;
        await assert.rejects(provider.readNovelInfo(SERIES), /desafio do Cloudflare/);
        assert.strictEqual(calls.length, 2);
    } finally {
        console.error = error;
    }
});

test('erro 5xx tenta de novo (backoff) e segue', async () => {
    let n = 0;
    stub([['https://freewebnovel.com/sort/latest-release', () => (n++ === 0 ? { status: 502, headers: {}, data: 'bad gateway' } : fixture('latest-release.html'))]]);
    const latest = await provider.getLatestReleases();
    assert.strictEqual(n, 2);
    assert.strictEqual(latest.length, 3);
});

// ------------------------------------------------------------------ live (opcional)
async function live() {
    provider.httpGet = realHttpGet;
    provider.minIntervalMs = 1000;
    provider.searchIntervalMs = 3500;
    const results = await provider.searchNovel('sword hound');
    assert(results.some(r => r.url === SERIES));
    console.log(`  live busca: ${results.length} resultado(s)`);

    const info = await provider.readNovelInfo(SERIES);
    const list = info.data[0].chapters;
    assert(info.chapters >= 490);
    assert.strictEqual(info.chapterListVia, 'ajax');
    assert.strictEqual(list[0].name, 'Hellhound (1)');
    const idx = list.map(c => c.index);
    assert(idx.every((v, i) => i === 0 || v > idx[i - 1]));
    console.log(`  live obra: ${info.chapters} capítulos (site: ${info.siteChapterTotal}), último ${list[list.length - 1].url}`);

    const { content } = await provider.downloadChapterBody(list[0].url);
    const ps = paragraphsOf(content);
    assert(ps.length > 50);
    console.log(`  live capítulo 1: ${ps.length} parágrafos`);

    const latest = await provider.getLatestReleases();
    assert(latest.length > 0);
    console.log(`  live lançamentos: ${latest.length} obras`);
}

(async () => {
    let failed = 0;
    for (const { name, fn } of tests) {
        try {
            await fn();
            console.log(`ok   ${name}`);
        } catch (error) {
            failed++;
            const detail = error.actual !== undefined ? `\n     actual: ${JSON.stringify(error.actual)}` : '';
            console.log(`FAIL ${name}\n     ${error.stack.split('\n').slice(0, 3).join('\n     ')}${detail}`);
        }
    }
    if (LIVE && !failed) {
        try {
            await live();
            console.log('ok   live');
        } catch (error) {
            failed++;
            console.log(`FAIL live\n     ${error.stack.split('\n').slice(0, 3).join('\n     ')}`);
        }
    }
    console.log(failed ? `${failed} falha(s)` : `ok (${tests.length} testes${LIVE ? ' + live' : ''})`);
    process.exit(failed ? 1 : 0);
})();
