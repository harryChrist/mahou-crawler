// Uso: node test/roliascan.test.js          (offline, só fixtures de test/fixtures/roliascan)
//      node test/roliascan.test.js --live   (offline + ~6 requests reais, espaçados 1,5 s)
// Fixtures: páginas reais do roliascan.com aparadas (poucos parágrafos) + itens marcados com
// "_synthetic": true onde o site não tem o caso (capítulo trancado, idioma, duplicado, decimal).
require('module-alias/register');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const cheerio = require('cheerio');
const provider = require('../src/source/en/roliascan');

const FIX = path.join(__dirname, 'fixtures', 'roliascan');
const fixture = (name) => fs.readFileSync(path.join(FIX, name), 'utf8');
const json = (name) => JSON.parse(fixture(name));
const LIVE = process.argv.includes('--live');

const realRequest = provider.request.bind(provider);
const calls = [];

// Troca o HTTP do provider por um roteador de fixtures; URL desconhecida = falha (garante offline).
function stub(routes) {
    provider.minIntervalMs = 0;
    provider.request = async (config) => {
        const key = config.url + (config.params ? `?${new URLSearchParams(config.params)}` : '');
        calls.push({ key, config });
        for (const [pattern, reply] of routes) {
            if (pattern instanceof RegExp ? pattern.test(key) : key === pattern) {
                return { data: typeof reply === 'function' ? reply(config) : reply, status: 200, headers: {} };
            }
        }
        throw new Error(`teste offline: request inesperado ${key}`);
    };
}

const paragraphsOf = (html) => {
    const $ = cheerio.load(html, null, false);
    return $('p').map((_, el) => $(el).text()).get();
};

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ------------------------------------------------------------------ carga do módulo
test('módulo carrega sem rede e registra nome/baseUrl', () => {
    assert.strictEqual(provider.name, 'roliascan');
    assert.strictEqual(provider.baseUrl, 'https://roliascan.com');
    assert.strictEqual(calls.length, 0);
});

// ------------------------------------------------------------------ URLs
test('normalização de URL (www, http, sem esquema, query, hash, barra final)', () => {
    const canon = 'https://roliascan.com/manga/the-martial-way-novel/';
    for (const input of [
        'https://roliascan.com/manga/the-martial-way-novel/',
        'http://www.roliascan.com/manga/the-martial-way-novel',
        'roliascan.com/manga/the-martial-way-novel/?utm=x#chapters',
        'https://WWW.RoliaScan.com/manga/the-martial-way-novel?a=1',
        '/manga/the-martial-way-novel',
    ]) assert.strictEqual(provider.normalizeUrl(input), canon, input);
    assert.strictEqual(provider.seriesUrlFrom('https://roliascan.com/read/the-martial-way-novel/ch1-438548'), canon);
    assert.strictEqual(provider.chapterUrlFrom('www.roliascan.com/read/the-martial-way-novel/ch1-438548?x=1'),
        'https://roliascan.com/read/the-martial-way-novel/ch1-438548/');
    assert.throws(() => provider.normalizeUrl('https://example.com/manga/x/'), /não é do roliascan\.com/);
    assert.throws(() => provider.chapterUrlFrom('https://roliascan.com/manga/x/'), /URL de capítulo inválida/);
});

// ------------------------------------------------------------------ página da obra / filtro de tipo
test('página de novel: metadados e tipo', () => {
    const info = provider.parseNovelPage(fixture('novel-the-martial-way.html'), 'u');
    assert.strictEqual(info.type, 'novel');
    assert.deepStrictEqual(info.typeMarkers, ['novel', 'novel', 'novel']);
    assert.strictEqual(info.mangaId, '438546');
    assert.strictEqual(info.title, 'The Martial Way');
    assert.deepStrictEqual(info.titles, ['The Martial Way', 'Learning Martial Arts', '무공을 배우다', 'Martial Arts Survival Guide']);
    assert.deepStrictEqual(info.author, ['Wooden Horse']);
    assert.deepStrictEqual(info.genres, ['Action', 'Adventure', 'Fantasy', 'Martial Arts']);
    assert.strictEqual(info.status, 'Ongoing');
    assert.strictEqual(info.coverUrl, 'https://roliascan.com/content/media/manga-438546-cover-1796600247.webp');
    assert.strictEqual(info.synopsis.split('\n\n').length, 4);
    assert(info.synopsis.startsWith('From the author of Damn Reincarnation'));
});

test('manhwa com slug "-novel" é rejeitada antes de buscar capítulos', async () => {
    const url = 'https://roliascan.com/manga/omniscient-first-person-s-viewpoint-novel/';
    const info = provider.parseNovelPage(fixture('manhwa-omniscient-first-person-s-viewpoint.html'), url);
    assert.strictEqual(info.type, 'manhwa');
    stub([[url, fixture('manhwa-omniscient-first-person-s-viewpoint.html')]]);
    calls.length = 0;
    await assert.rejects(provider.readNovelInfo(url), { message: 'RoliaScan: esta obra não é novel (tipo: manhwa)' });
    assert.strictEqual(calls.length, 1, 'não pode chamar a API de capítulos');
});

test('marcadores conflitantes ou ausentes = não é novel', () => {
    const html = fixture('novel-the-martial-way.html').replace('"genre":"Novel"', '"genre":"Manhua"');
    assert.strictEqual(provider.parseNovelPage(html, 'u').type, 'manhua');
    const bare = '<html><head><title>X</title></head><body data-manga-id="1"><h1>X</h1></body></html>';
    assert.strictEqual(provider.parseNovelPage(bare, 'u').type, null);
    assert.throws(() => provider.assertNovel(provider.parseNovelPage(bare, 'u')), /não é novel \(tipo: desconhecido\)/);
});

// ------------------------------------------------------------------ lista de capítulos
test('readNovelInfo: paginação da API, formato mvlempyr, index = número do site', async () => {
    const pages = json('chapters-api-martial-way.json');
    const url = 'https://roliascan.com/manga/the-martial-way-novel/';
    const api = 'https://roliascan.com/auth/manga-chapters?manga_id=438546&limit=3&order=ASC';
    stub([
        [url, fixture('novel-the-martial-way.html')],
        [/manga-chapters\?manga_id=438546&offset=0&/, pages.p0],
        [/manga-chapters\?manga_id=438546&offset=3&/, pages.p3],
        [/manga-chapters\?manga_id=438546&offset=6&/, pages.p6],
    ]);
    provider.chapterPageSize = 3;
    calls.length = 0;
    try {
        const info = await provider.readNovelInfo('http://www.roliascan.com/manga/the-martial-way-novel?ref=1');
        assert.strictEqual(calls.length, 4);
        assert(api);
        assert.strictEqual(info.title, 'The Martial Way');
        assert.strictEqual(info.chapters, 7);
        assert.strictEqual(info.volumes, 1);
        assert.strictEqual(info.lockedChapters, 0);
        assert.strictEqual(info.siteChapterTotal, 7);
        const list = info.data[0].chapters;
        assert.deepStrictEqual(list.map(c => c.index), [1, 2, 3, 4, 5, 6, 7]);
        assert.deepStrictEqual(list[0], {
            capitulo: 'Chapter 1',
            name: 'Learning Martial Arts - Prologue',
            url: 'https://roliascan.com/read/the-martial-way-novel/ch1-438548/',
            index: 1,
            volume: null,
        });
        assert(list.every(c => c.capitulo === `Chapter ${c.index}` && c.volume === null && c.url.startsWith('https://roliascan.com/read/')));
        assert.deepStrictEqual(Object.keys(info).slice(0, 10), ['title', 'coverUrl', 'author', 'titles', 'genres', 'synopsis', 'status', 'chapters', 'volumes', 'data']);
    } finally {
        provider.chapterPageSize = 500;
    }
});

test('lista mista: anomalias, bloqueados, duplicados, decimal, buraco', () => {
    const items = json('chapters-api-items.json');
    const { chapters, locked, skipped } = provider.buildChapterList(items);
    const byUrl = Object.fromEntries(chapters.map(c => [c.url, c]));
    const R = 'https://roliascan.com/read/the-regressor-and-the-blind-saint-novel/';

    // capítulo 0 (prólogo) e "Chapter 0" no índice 1 (numeração da obra deslocada)
    assert.deepStrictEqual([byUrl[`${R}ch0-343716/`].index, byUrl[`${R}ch0-343716/`].name], [0, 'Prologue']);
    assert.strictEqual(byUrl[`${R}ch1-166135/`].name, 'Chapter 1');
    // duplicado de outro grupo (id maior) sai; o original fica
    assert(!byUrl[`${R}ch2-900001/`]);
    assert(skipped.some(s => s.url === `${R}ch2-900001/` && /repetido/.test(s.motivo)));
    // decimal entra entre 2 e 3
    assert.deepStrictEqual([byUrl[`${R}ch2-5-900002/`].index, byUrl[`${R}ch2-5-900002/`].capitulo, byUrl[`${R}ch2-5-900002/`].name], [2.5, 'Chapter 2.5', 'Side Story']);
    // idioma != en e capítulo em imagem ficam fora
    assert(skipped.some(s => /idioma pt-br/.test(s.motivo)));
    assert(skipped.some(s => /imagem/.test(s.motivo)));
    // bloqueados: flag na API e cadeado no título
    assert.deepStrictEqual(locked.map(l => l.index), [213, 214]);
    assert(!chapters.some(c => c.index === 213 || c.index === 214));
    // buraco real do site (211) continua buraco
    assert(!chapters.some(c => c.index === 211));
    // nomes
    assert.strictEqual(chapters.find(c => c.index === 80).name, 'Investing');
    assert.strictEqual(chapters.find(c => c.index === 366).name, 'Chapter 366');
    assert.strictEqual(chapters.find(c => c.index === 84).name, 'The Bull Demon of Two Divinities, Bodhi Blood Tears_2');
    assert.strictEqual(chapters.find(c => c.index === 274).name, 'Episode 89: Partner (2)');
    // índice único e crescente
    const idx = chapters.map(c => c.index);
    assert(idx.every((v, i) => i === 0 || v > idx[i - 1]), 'index crescente e único');
    assert.strictEqual(chapters.length + locked.length + skipped.length, items.length);
});

test('index estável: ordem de chegada e capítulos novos não mudam o index de quem já existia', () => {
    const items = json('chapters-api-items.json');
    const before = Object.fromEntries(provider.buildChapterList(items).chapters.map(c => [c.url, c.index]));
    const novos = [
        { ...items[0], id: '999001', chapter: '215', title: 'New', url: 'https://roliascan.com/read/the-regressor-and-the-blind-saint-novel/ch215-999001/' },
        { ...items[0], id: '999002', chapter: '211', title: 'Gap filled later', url: 'https://roliascan.com/read/the-regressor-and-the-blind-saint-novel/ch211-999002/' },
    ];
    const after = provider.buildChapterList([...novos, ...items].reverse()).chapters;
    for (const c of after) if (before[c.url] !== undefined) assert.strictEqual(c.index, before[c.url], c.url);
    assert.strictEqual(after.find(c => c.url.endsWith('ch211-999002/')).index, 211);
    // número vindo só da URL (campo vazio): ch197-1-500376 -> 197.1
    assert.strictEqual(provider.parseChapterNumber({ chapter: '', url: 'https://roliascan.com/read/x/ch197-1-500376/' }), 197.1);
});

test('nome do capítulo sem o prefixo "Chapter N"', () => {
    const cases = [
        ['1: Nightmare Begins', 1, 'Nightmare Begins'],
        ['Chapter 260 – The Prison', 260, 'The Prison'],
        ['Ch. 1 - Rebirth', 1, 'Rebirth'],
        ['1. Good Morning Brother', 1, 'Good Morning Brother'],
        ['Chapter 7477 Greatest Son, Terrible Race', 7477, 'Greatest Son, Terrible Race'],
        ['Chapter 82: The Bull Demon【First Subscription Request!!!】_2', 84, 'The Bull Demon_2'],
        ['Chapter 296 Chapter 283 4th Rank', 296, '4th Rank'],
        ['Chapter 374.5', 377, 'Chapter 377'],
        ['Episode 89: Partner (2)', 274, 'Episode 89: Partner (2)'],
        ['451 Spirit Pivot_1', 459, '451 Spirit Pivot_1'],
        ['Learning Martial Arts - Prologue', 1, 'Learning Martial Arts - Prologue'],
        ['5 Years Later', 5, '5 Years Later'],
        ['Chapter 3: 3 Days', 3, '3 Days'],
        ['N/A', 12, 'Chapter 12'],
        ['', 3, 'Chapter 3'],
    ];
    for (const [raw, index, expected] of cases) assert.strictEqual(provider.cleanChapterName(raw, index), expected, raw);
});

// ------------------------------------------------------------------ limpeza do capítulo
const chapterCases = [
    // [fixture, parágrafos antes, depois, textos que têm que sumir, primeiro parágrafo esperado]
    ['chapter-lotm-1.html', 6, 5, ['Translator: AtlasStudios Editor: AtlasStudios'], 'Painful!'],
    ['chapter-kidnapped-dragons-274.html', 5, 4, ['Episode 89: Partner (2)'], 'Time flew by'],
    ['chapter-immortality-458.html', 9, 7, ['```'], 'Bai Zisheng and Bai Zixi'],
    ['chapter-myst-might-mayhem-517.html', 5, 4, ['Chapter 497.20 – Side Story 6 Part 3'], 'Flame of the Abyss (3)'],
    ['chapter-damn-reincarnation-1.html', 4, 3, ['By: xImpulse'], 'I used to think I was a genius.'],
    ['chapter-orv-1.html', 4, 3, ['Prologue – There are three ways to survive in a ruined world.'], '[There are three ways'],
    ['chapter-damn-reincarnation-396.html', 5, 5, [], '“Even so, wasn'],
    ['chapter-shadow-slave-3241.html', 5, 5, [], 'Shadow remained silent'],
];
for (const [file, before, after, gone, first] of chapterCases) {
    test(`limpeza: ${file}`, () => {
        const html = fixture(file);
        const $ = cheerio.load(html);
        assert.strictEqual($('.reader-text p').length, before);
        const out = provider.extractChapterContent(html, file);
        const ps = paragraphsOf(out);
        assert.strictEqual(ps.length, after, `${file}: ${JSON.stringify(ps.map(p => p.slice(0, 40)))}`);
        for (const text of gone) assert(!ps.some(p => p.trim() === text), `${file}: sobrou "${text}"`);
        assert(ps[0].startsWith(first), `${file}: primeiro parágrafo "${ps[0].slice(0, 60)}"`);
        assert(!/<!--|class=|style=|data-|<div|<script|<span/.test(out), `${file}: sobrou atributo/comentário/tag`);
        assert(/^(<p>[\s\S]*?<\/p>)+$/.test(out), `${file}: saída tem algo fora de <p>`);
    });
}

test('nota do tradutor (rodapé [1]) é mantida', () => {
    const ps = paragraphsOf(provider.extractChapterContent(fixture('chapter-damn-reincarnation-396.html')));
    assert(ps.some(p => /rai-tarded\.’\[1\]$/.test(p)));
    assert.strictEqual(ps[ps.length - 1], '1. Rai came up in ch 338 and is a nickname given to Raimira 👈');
});

test('lixo sintético: anúncio, script, promo, marca d\'água, crédito no fim, texto solto com <br>', () => {
    const html = `<html><head><title>Chapter 9 - X (Novel) | Read Novel Online at roliascan.com</title></head><body>
        <div class="reader-text"><div class="rolia-ad-slot" data-ad-zone="top"><ins class="adsbygoogle"></ins></div>
        <p>Chapter 9: The Storm</p>
        <script>alert(1)</script><iframe src="https://ads.example"></iframe>
        <p style="color:red" class="x">He opened the door. <span>It creaked.</span> <a href="https://x">Nobody</a> came.</p>
        <p>&nbsp;</p>
        <p>Read the latest chapters at roliascan.com!</p>
        <p>Support us on Patreon: https://patreon.com/someone</p>
        <p>Join our Discord: discord.gg/abcdef</p>
        <p>https://ko-fi.com/someone</p>
        <p>“Don't forget to pay your monthly subscription,” the captain said.</p>
        <p>Neither of them needed translation programs to understand it.</p>
        <div>Loose line one<br>Loose line two</div>
        <p>TL: Foo | ED: Bar</p>
        <p>Translated by: Someone</p>
        </div></body></html>`;
    const ps = paragraphsOf(provider.extractChapterContent(html));
    assert.deepStrictEqual(ps, [
        'He opened the door. It creaked. Nobody came.',
        '“Don\'t forget to pay your monthly subscription,” the captain said.',
        'Neither of them needed translation programs to understand it.',
        'Loose line one',
        'Loose line two',
    ]);
});

test('erros claros: capítulo de manhwa, sem texto, vazio, bloqueado', async () => {
    assert.throws(() => provider.extractChapterContent(fixture('chapter-manhwa-omniscient-first-person-20.html'), 'u'),
        /capítulo não é de novel \(tipo: manhwa\)/);
    const novelTitle = '<title>Chapter 1 - X (Novel) | Read Novel Online at roliascan.com</title>';
    assert.throws(() => provider.extractChapterContent(`<html><head>${novelTitle}</head><body><div id="reader-media"></div><div id="access-denied-container"></div></body></html>`),
        /restrito ou sem texto/);
    assert.throws(() => provider.extractChapterContent(`<html><head>${novelTitle}</head><body><p>x</p></body></html>`), /não encontrado/);
    assert.throws(() => provider.extractChapterContent(`<html><head>${novelTitle}</head><body><div class="reader-text"><p> </p><p>Translator: X</p></div></body></html>`), /vazio/);
    assert.throws(() => provider.extractChapterContent(`<html><head>${novelTitle}</head><body><div class="reader-text"><p>This chapter is locked. Unlock this chapter with coins.</p></div></body></html>`), /bloqueado/);

    const url = 'https://roliascan.com/read/the-lotm/ch1-1/';
    stub([[url, fixture('chapter-lotm-1.html')]]);
    const { content } = await provider.downloadChapterBody('roliascan.com/read/the-lotm/ch1-1', false);
    assert(!/\n/.test(content) && !/"/.test(content));
    assert.strictEqual(paragraphsOf(content).length, 5);
});

// ------------------------------------------------------------------ busca e lançamentos
test('searchNovel: filtro de tipo no servidor + 2ª trava local, paginação', async () => {
    const page = json('browse-load-novel.json');
    const bodies = [];
    stub([[/\/wp-json\/manga\/v1\/load$/, (config) => { bodies.push(config.data); return config.data.page === 1 ? page : []; }]]);
    provider.browsePageSize = 4;
    try {
        const results = await provider.searchNovel('');
        assert.strictEqual(bodies.length, 2, 'página cheia -> pede a próxima; vazia -> para');
        assert(bodies.every(b => b.types === '["Novel"]' && b.search === ''));
        assert.strictEqual(results.length, 3);
        assert(!results.some(r => /omniscient-first-person-s-viewpoint-novel\/$/.test(r.url)), 'manhwa vazou');
        assert.strictEqual(results[0].title, 'Noble Lady Reformation Guide');
        assert.deepStrictEqual(results[1], {
            url: 'https://roliascan.com/manga/the-martial-way-novel/',
            title: 'The Martial Way',
            imageUrl: 'https://roliascan.com/content/media/manga-438546-cover-1796600247.webp',
            chapter: null,
            status: 'Ongoing',
        });
        assert.strictEqual(results[2].title, 'Invincible Mumu');
    } finally {
        provider.browsePageSize = 24;
    }
    bodies.length = 0;
    stub([[/\/wp-json\/manga\/v1\/load$/, (config) => { bodies.push(config.data); return page.slice(0, 1); }]]);
    await provider.searchNovel('  martial  ');
    assert.deepStrictEqual([bodies.length, bodies[0].search], [1, 'martial']);
});

test('getLatestReleases: só o bloco de novels do /home/', async () => {
    stub([['https://roliascan.com/home/', fixture('home-latest.html')]]);
    const latest = await provider.getLatestReleases();
    assert.strictEqual(latest.length, 3);
    assert(!latest.some(r => /omniscient-first-person-s-viewpoint-novel\/$/.test(r.url)), 'manhwa vazou');
    assert.deepStrictEqual(latest[0], {
        url: 'https://roliascan.com/manga/got-dropped-into-a-ghost-story-still-gotta-work-novel/',
        title: 'Got Dropped into a Ghost Story, Still Gotta Work',
        chapter: 'Chapter 252',
        imageUrl: 'https://roliascan.com/content/media/manga-126458-cover-1777755747.jpg',
    });
    assert.throws(() => provider.parseLatestFromHome('<html><body></body></html>'), /layout mudou/);
});

// ------------------------------------------------------------------ live (opcional)
async function live() {
    provider.request = realRequest;
    provider.minIntervalMs = 1500;
    const found = await provider.searchNovel('martial way');
    assert(found.length >= 1 && found.some(r => r.url === 'https://roliascan.com/manga/the-martial-way-novel/'));
    console.log(`  live search "martial way": ${found.length} novels`);

    const info = await provider.readNovelInfo('http://www.roliascan.com/manga/the-martial-way-novel?x=1');
    const list = info.data[0].chapters;
    const idx = list.map(c => c.index);
    assert(idx.every((v, i) => i === 0 || v > idx[i - 1]));
    assert.strictEqual(info.chapters + info.lockedChapters + info.skippedChapters, info.siteChapterTotal);
    console.log(`  live The Martial Way: ${info.chapters} capítulos (site: ${info.siteChapterTotal}), 1º ${list[0].url}, último ${list[list.length - 1].url}`);

    const { content } = await provider.downloadChapterBody(list[1].url);
    const ps = paragraphsOf(content);
    assert(ps.length > 5);
    console.log(`  live capítulo ${list[1].index}: ${ps.length} parágrafos`);

    await assert.rejects(provider.readNovelInfo('https://roliascan.com/manga/omniscient-first-person-s-viewpoint-novel/'), /não é novel \(tipo: manhwa\)/);
    const latest = await provider.getLatestReleases();
    assert(latest.length > 0);
    console.log(`  live latest: ${latest.length} novels`);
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
