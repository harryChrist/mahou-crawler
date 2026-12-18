// Uso: node test/novelfull.test.js          (offline, só fixtures de test/fixtures/novelfull)
//      node test/novelfull.test.js --live   (também bate de leve nos sites: ~7 requests no .com, ~15 no .net)
// Testa os providers novelfull (novelfull.com) e novelfullnet (novelfull.net) e o template
// src/template/NovelFullClassic.js. Estudo e regras: docs/providers/novelfull.md.
require('module-alias/register');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const cheerio = require('cheerio');

const NovelFullClassic = require('../src/template/NovelFullClassic');
const com = require('../src/source/en/novelfull');
const net = require('../src/source/en/novelfullnet');

const H = NovelFullClassic.helpers;
const FIX = path.join(__dirname, 'fixtures', 'novelfull');
const read = (file) => fs.readFileSync(path.join(FIX, file), 'utf8');
const lists = JSON.parse(read('chapter-lists.json'));
const LIVE = process.argv.includes('--live');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const flat = (result) => result.data.flatMap(volume => volume.chapters);
const byName = (chapters, re) => chapters.find(c => re.test(c.name));

function assertIndexInvariants(chapters, label) {
    const keys = new Set();
    for (let i = 0; i < chapters.length; i++) {
        const c = chapters[i];
        assert(Number.isFinite(c.index), `${label}: índice não numérico em ${c.url}`);
        assert.strictEqual(c.capitulo, `Chapter ${c.index}`, `${label}: capitulo fora do padrão em ${c.url}`);
        const key = `${c.volume}|${c.index}`;
        assert(!keys.has(key), `${label}: chave (volume,index) repetida ${key}`);
        keys.add(key);
        if (i > 0 && chapters[i - 1].volume === c.volume) {
            assert(c.index > chapters[i - 1].index, `${label}: índice não cresce em ${c.url}`);
        }
    }
}

// Provider "offline": troca o HTTP por um mapa url -> conteúdo (ou função).
function stubFetch(provider, routes) {
    const calls = [];
    provider.fetchText = async (url) => {
        calls.push(url);
        for (const [pattern, value] of routes) {
            if (typeof pattern === 'string' ? url === pattern : pattern.test(url)) {
                return typeof value === 'function' ? value(url) : value;
            }
        }
        throw new Error(`stub: URL inesperada ${url}`);
    };
    return calls;
}

// ---------------------------------------------------------------------------------------------
test('carrega os dois providers sem rede, nomes e baseUrl', () => {
    assert.strictEqual(com.name, 'novelfull');
    assert.strictEqual(com.baseUrl, 'https://novelfull.com');
    assert.strictEqual(net.name, 'novelfullnet');
    assert.strictEqual(net.baseUrl, 'https://novelfull.net');
    assert.strictEqual(com.type, 'novel');
    assert.strictEqual(net.catalog, null, 'catálogo do sitemap não pode carregar no require');
});

test('normalização de URL (www, http, barra, ?page, só caminho) e URL de outro domínio', () => {
    const want = 'https://novelfull.com/renegade-immortal.html';
    for (const input of [
        'http://www.novelfull.com/renegade-immortal.html?page=3',
        'https://novelfull.com/renegade-immortal.html/',
        'novelfull.com/renegade-immortal.html#list-chapter',
        '/renegade-immortal.html',
        'renegade-immortal',
    ]) {
        assert.strictEqual(com.novelUrlFrom(input), want, input);
    }
    assert.strictEqual(com.novelUrlFrom('https://novelfull.com/renegade-immortal/postscript.html'), want);
    assert.strictEqual(net.normalizeUrl('http://www.novelfull.net/a/chapter-1.html?x=1'), 'https://novelfull.net/a/chapter-1.html');
    assert.throws(() => com.normalizeUrl('https://novelfull.net/renegade-immortal.html'), /não pertence a novelfull\.com/);
    assert.throws(() => net.normalizeUrl('https://novelbin.me/x.html'), /não pertence/);
});

test('parseChapterTitle: prefixos, número secundário, ZWSP, livros', () => {
    const p = H.parseChapterTitle;
    assert.deepStrictEqual(p('Chapter 644 - 643: Completely Different'), { title: 'Chapter 644 - 643: Completely Different', volume: null, number: 644, name: 'Completely Different' });
    assert.strictEqual(p('\u200b  Chapter 2131: Could You Be More Childish? (2)').number, 2131);
    assert.strictEqual(p('Chapter - 1344, Ice Road').number, 1344);
    assert.strictEqual(p('Chapter - 1344, Ice Road').name, 'Ice Road');
    assert.strictEqual(p('Chapter 250.1Huo Yuhao VS Wang Qiu\'er').number, 250.1);
    assert.strictEqual(p('Chapter 1740 (2) - Double Elements Armor (2)').name, 'Double Elements Armor (2)');
    assert.strictEqual(p('Chapter 1501 - 1501 Release That Witch: Side Story (Part 3)').name, 'Release That Witch: Side Story (Part 3)');
    assert.strictEqual(p('Chapter 1796 - 1788').name, 'Chapter 1796 - 1788', 'sem nome: fica o título');
    assert.deepStrictEqual(p('Book 21 - RWX’s Afterword'), { title: 'Book 21 - RWX’s Afterword', volume: 21, number: null, name: 'RWX’s Afterword' });
    assert.strictEqual(p('Book 2 - Chapter 1 – Magical Beast, Shadowmouse').volume, 2);
    assert.strictEqual(p('Arc F1.11 | Chapter 7: When War Ends').number, null);
    assert.strictEqual(p('Postscript').number, null);
});

// ---------------------------------------------------------------------------------------------
// Estratégia de índice
test('índice: renegade-immortal (parte repetida, decimal do site, posfácio)', () => {
    const result = H.buildChapterVolumes(lists['renegade-immortal']);
    const chapters = flat(result);
    assertIndexInvariants(chapters, 'renegade');
    assert.strictEqual(result.mode, 'titulo');
    assert.strictEqual(byName(chapters, /^Escaping alive \(1\)$/).index, 717);
    assert.strictEqual(byName(chapters, /^Thunder Prison\(2\)$/).index, 717.01);
    assert.strictEqual(byName(chapters, /Opens Once More \(1\)/).index, 975.1, 'decimal do próprio site vale');
    assert.strictEqual(byName(chapters, /^Break \(2\)$/).index, 1022.1);
    assert.strictEqual(byName(chapters, /^Double Elements Armor \(2\)$/).index, 1740.01);
    const post = chapters[chapters.length - 1];
    assert.strictEqual(post.name, 'Postscript');
    assert.strictEqual(post.index, 2088.01);
    assert.strictEqual(post.capitulo, 'Chapter 2088.01');
    assert.strictEqual(post.indexSource, 'interpolado');
    assert.strictEqual(post.volume, null);
});

test('índice: seventh-young-lady (número repetido em ordem trocada, ZWSP no título)', () => {
    const chapters = flat(H.buildChapterVolumes(lists['seventh-young-lady']));
    assertIndexInvariants(chapters, 'gfn');
    const six = chapters.find(c => /kehrs-invitation-6/.test(c.url));
    const five = chapters.find(c => /kehrs-invitation-5/.test(c.url));
    assert.strictEqual(six.index, 1906, 'primeira ocorrência fica com o número');
    assert.strictEqual(five.index, 1906.01, 'repetida vira intermediária (ordem do site preservada)');
    assert.strictEqual(chapters.find(c => /conflict-3/.test(c.url)).index, 1920.01);
    assert.strictEqual(chapters.find(c => /could-you-be-more-childish-2/.test(c.url)).index, 2131);
    assert.strictEqual(chapters[chapters.length - 1].index, 2760, 'URL chapter-2760 (lista tem 2756 itens no site)');
});

test('índice: tensei (Prologue e Intermissions sem número)', () => {
    const chapters = flat(H.buildChapterVolumes(lists['tensei-slime']));
    assertIndexInvariants(chapters, 'tensei');
    assert.strictEqual(chapters.length, 417);
    assert.deepStrictEqual(chapters.filter(c => c.indexSource === 'interpolado').map(c => c.index), [0.01, 18.01, 143.01, 161.01, 185.01]);
    assert.strictEqual(chapters[0].name, 'Prologue');
    assert.strictEqual(chapters[chapters.length - 1].index, 413);
});

test('índice: unrivaled-tang-sect (partes 1.1..1.4, 80.2 repetido, "250.1Huo")', () => {
    const chapters = flat(H.buildChapterVolumes(lists['unrivaled-tang-sect']));
    assertIndexInvariants(chapters, 'tang');
    assert.strictEqual(chapters[0].index, 0.01);
    assert.strictEqual(chapters[1].index, 1.1);
    const dupes = chapters.filter(c => /^80\.2/.test(String(c.index)));
    assert.deepStrictEqual(dupes.map(c => c.index), [80.2, 80.21]);
    assert(chapters.some(c => c.index === 250.1 && c.name.startsWith('Huo Yuhao')));
    assert.strictEqual(chapters[chapters.length - 1].index, 622.4);
});

test('índice: martial-peak ("Chapter - 1344", número digitado errado)', () => {
    const chapters = flat(H.buildChapterVolumes(lists['martial-peak']));
    assertIndexInvariants(chapters, 'mp');
    assert.strictEqual(byName(chapters, /^Ice Road$/).index, 1344);
    assert.strictEqual(byName(chapters, /^Who Benefited The Most$/).index, 451.01);
});

test('índice: .com renumerado ("Chapter 644 - 643") usa o 1º número', () => {
    const chapters = flat(H.buildChapterVolumes(lists['rebirth-renumbered']));
    assertIndexInvariants(chapters, 'rebirth');
    const last = chapters[chapters.length - 1];
    assert.strictEqual(last.index, 644);
    assert.strictEqual(last.name, 'Completely Different');
});

test('índice: Coiling Dragon no .com (reinicia a cada livro sem dizer o livro) -> posição', () => {
    const result = H.buildChapterVolumes(lists['coiling-dragon-com']);
    const chapters = flat(result);
    assert.strictEqual(result.mode, 'posicao');
    assert.deepStrictEqual(chapters.map(c => c.index), chapters.map((_, i) => i + 1));
    assert(result.notes.some(n => /posição/.test(n)));
    assertIndexInvariants(chapters, 'coiling-com');
});

test('índice: Coiling Dragon no .net ("Book N - ...") -> volumes reais', () => {
    const $ = cheerio.load(read('net-novel-coiling-dragon.html'));
    const firstPage = net.parseChapterListPage($);
    const tail = $('#latest-chapter li a').map((_, a) => ({ title: $(a).attr('title'), url: net.absolute($(a).attr('href')) })).get().reverse();
    const result = H.buildChapterVolumes([...firstPage, ...tail]);
    const chapters = flat(result);
    assertIndexInvariants(chapters, 'coiling-net');
    assert.strictEqual(result.useVolumes, true);
    assert.deepStrictEqual(result.data.map(v => v.name), ['Book 1', 'Book 2', 'Book 21']);
    const b2c1 = chapters.find(c => /magical-beast-shadowmouse/.test(c.url));
    assert.deepStrictEqual([b2c1.volume, b2c1.index, b2c1.capitulo, b2c1.name], [2, 1, 'Chapter 1', 'Magical Beast, Shadowmouse']);
    const afterwords = chapters.filter(c => /afterword/i.test(c.url));
    assert.deepStrictEqual(afterwords.map(c => [c.volume, c.index]), [[21, 44.01], [21, 44.02]]);
});

test('índice estável: capítulos novos no fim e side story inserida não mexem nos antigos', () => {
    const base = lists['tensei-slime'];
    const before = new Map(flat(H.buildChapterVolumes(base)).map(c => [c.url, c.index]));
    const appended = [...base,
        { title: 'Chapter 414 - New', url: 'https://novelfull.com/x/chapter-414.html' },
        { title: 'Side Story 1', url: 'https://novelfull.com/x/side-story-1.html' },
        { title: 'Chapter 415', url: 'https://novelfull.com/x/chapter-415.html' }];
    const after = flat(H.buildChapterVolumes(appended));
    after.filter(c => before.has(c.url)).forEach(c => assert.strictEqual(c.index, before.get(c.url), `mudou ${c.url}`));
    assert.deepStrictEqual(after.slice(-3).map(c => c.index), [414, 414.01, 415]);

    const ri = lists['renegade-immortal'];
    const riBefore = new Map(flat(H.buildChapterVolumes(ri)).map(c => [c.url, c.index]));
    const inserted = [...ri.slice(0, 2), { title: 'Side Story: Wang Lin', url: 'https://novelfull.com/renegade-immortal/side-story.html' }, ...ri.slice(2)];
    const riAfter = flat(H.buildChapterVolumes(inserted));
    riAfter.filter(c => riBefore.has(c.url)).forEach(c => assert.strictEqual(c.index, riBefore.get(c.url)));
    assert.strictEqual(riAfter[2].index, 2.01);
    // Posfácio no fim continua 2088.01 mesmo se o site publicar um 2089 depois dele.
    const more = flat(H.buildChapterVolumes([...ri, { title: 'Chapter 2089 - Extra', url: 'https://novelfull.com/renegade-immortal/chapter-2089.html' }]));
    assert.strictEqual(more.find(c => c.name === 'Postscript').index, 2088.01);
});

test('índice estável: sequência sem número no fim que cresce (a-date-with-faet) não muda os antigos', () => {
    const base = Array.from({ length: 20 }, (_, i) => ({ title: `${i + 1}. Title ${i + 1}`, url: `https://novelfull.net/x/${i + 1}.html` }));
    const tail = (count) => Array.from({ length: count }, (_, i) => ({ title: `The Aftermath – Part ${i + 1}`, url: `https://novelfull.net/x/aftermath-${i + 1}.html` }));
    const nine = flat(H.buildChapterVolumes([...base, ...tail(9)]));
    const twelve = flat(H.buildChapterVolumes([...base, ...tail(12)]));
    nine.forEach((c, i) => assert.strictEqual(twelve[i].index, c.index, c.url));
    assert.deepStrictEqual(twelve.slice(20, 22).map(c => c.index), [20.01, 20.02]);
    // e quando a numeração volta ("4. ..."), a sequência vira intermediária sem mudar de valor
    const resumed = flat(H.buildChapterVolumes([...base, ...tail(12), { title: '21. Back', url: 'https://novelfull.net/x/21.html' }]));
    twelve.forEach((c, i) => assert.strictEqual(resumed[i].index, c.index, c.url));
});

test('interpolate: passo decimal e ponto flutuante', () => {
    assert.deepStrictEqual(H.interpolate(975, 975.1, 1), [975.01]);
    assert.deepStrictEqual(H.interpolate(717, 718, 1), [717.01]);
    assert.deepStrictEqual(H.interpolate(10, 11, 10).slice(-2), [10.09, 10.1]);
    assert.deepStrictEqual(H.interpolate(0, 1.1, 1), [0.01]);
    assert.deepStrictEqual(H.interpolate(149, Infinity, 3), [149.01, 149.02, 149.03], 'fim da lista: sem teto');
    assert.deepStrictEqual(H.interpolate(80.2, 80.3, 1), [80.21]);
});

// ---------------------------------------------------------------------------------------------
// Páginas de obra e listagens
test('.com: página da obra (renegade immortal)', () => {
    const $ = cheerio.load(read('com-novel-renegade-immortal.html'));
    const info = com.parseNovelPage($, 'https://novelfull.com/renegade-immortal.html');
    assert.strictEqual(info.title, 'Renegade Immortal');
    assert.strictEqual(info.coverUrl, 'https://novelfull.com/uploads/webp/novel/renegade-immortal-bb3154bc9d.webp');
    assert.deepStrictEqual(info.authors, ['Er Gen', '耳根']);
    assert.deepStrictEqual(info.altNames, ['R.I', 'Tiên Nghịch', 'Xian Ni', '仙逆']);
    assert(info.genres.includes('Xianxia') && info.genres.length === 10);
    assert.strictEqual(info.status, 'Completed');
    assert.strictEqual(info.source, 'Wuxiaworld');
    assert.strictEqual(info.novelId, '149');
    assert.strictEqual(info.lastPage, 42);
    assert(info.synopsis.startsWith('Wang Lin is a very smart boy'));
    assert(!/<|>/.test(info.synopsis));
    assert.strictEqual(com.parseChapterListPage($).length, 5);
});

test('.net: página da obra (coiling dragon)', () => {
    const $ = cheerio.load(read('net-novel-coiling-dragon.html'));
    const info = net.parseNovelPage($, 'https://novelfull.net/coiling-dragon.html');
    assert.strictEqual(info.title, 'Coiling Dragon');
    assert.match(info.coverUrl, /^https:\/\/novelfull\.net\/uploads\/thumbs\/coiling-dragon-.*\.jpg$/);
    assert.deepStrictEqual(info.authors, ['I Eat Tomatoes']);
    assert.strictEqual(info.status, 'Completed');
    assert.strictEqual(info.novelId, '65');
    assert.strictEqual(info.lastPage, 21);
    assert.strictEqual(info.totalChapters, 808);
    assert(info.synopsis.includes('\n\n'), 'sinopse em parágrafos');
    assert.strictEqual(net.parseChapterListPage($).length, 40);
});

test('listagens: busca/latest do .com, latest/completed do .net', () => {
    let $ = cheerio.load(read('com-search-martial.html'));
    let items = com.parseNovelList($);
    assert.deepStrictEqual(items.map(i => i.title), ['Martial God Asura', 'Martial Peak', 'Martial World']);
    assert.strictEqual(items[1].chapter, 'Chapter 6137, The Exiled (3)');
    assert.strictEqual(items[1].author, 'Momo');
    assert.strictEqual(items[2].status, 'Completed');
    assert(items.every(i => /^https:\/\/novelfull\.com\/.+\.html$/.test(i.url) && /^https:\/\/novelfull\.com\/uploads\//.test(i.imageUrl)));

    $ = cheerio.load(read('com-latest.html'));
    items = com.parseNovelList($);
    assert.strictEqual(items.length, 3);
    assert.strictEqual(items[0].chapter, 'Chapter 2420: Grim Reaper’s Space (10)');

    $ = cheerio.load(read('net-latest.html'));
    items = net.parseNovelList($);
    assert.strictEqual(items.length, 3);
    assert.deepStrictEqual(items[0], {
        url: 'https://novelfull.net/the-magical-emperor-from-hogwarts.html',
        title: 'The Magical Emperor From Hogwarts',
        imageUrl: 'https://novelfull.net/uploads/thumbs/the-magical-emperor-from-hogwarts-41ec3199221a90ade18e7389b599358b.jpg',
        chapter: 'Chapter 632',
    });
    assert.strictEqual(net.lastPageFromPagination($), 377);

    $ = cheerio.load(read('net-completed.html'));
    items = net.parseNovelList($);
    assert(items.every(i => i.status === 'Completed'));
});

test('.com: lista do ajax-chapter-option e conferência com a paginação', () => {
    const options = com.parseChapterOptions(read('com-ajax-chapter-option.html'));
    assert.strictEqual(options.length, 9);
    assert.strictEqual(options[0].url, 'https://novelfull.com/renegade-immortal/chapter-1-leaving-home.html');
    assert.strictEqual(options[8].title, 'Postscript');
    const page1 = options.slice(0, 5);
    assert.strictEqual(com.checkCompleteList(options, page1, 1).ok, true);
    assert.strictEqual(com.checkCompleteList(options, page1, 42).ok, false, '9 itens não batem com 42 páginas de 50');
    assert.strictEqual(com.checkCompleteList(options, [options[1]], 1).ok, false, 'ordem diferente da página 1');
});

// ---------------------------------------------------------------------------------------------
// Limpeza do corpo
function clean(provider, file) {
    const $ = cheerio.load(read(file));
    const title = provider.chapterTitleFromPage($);
    const { number, name } = H.parseChapterTitle(title);
    const result = H.cleanChapterContent($, $('#chapter-content'), { title, name, number });
    const texts = result.blocks.filter(b => b.type === 'text').map(b => b.text);
    return { ...result, texts, html: H.blocksToHtml(result.blocks, provider.baseUrl) };
}

const JUNK = /report chapter|if you find any errors|novel\s*full|reading on|patreon|translator:|editor:|edited by|liberspark|keyboard keys|<\/?i>|\u200b/i;

test('limpeza .com: report box, iframes, h3/h4 de título, créditos', () => {
    let r = clean(com, 'com-chapter-lotm-467.html');
    assert.strictEqual(r.texts.length, 7);
    assert(r.texts[0].startsWith('The iron-black coffin'));
    assert.deepStrictEqual(r.removed.map(x => x.reason).sort(), ['creditos', 'marca-dagua', 'titulo']);
    assert(r.removed.some(x => x.text === 'Translator: Atlas Studios Editor: Atlas Studios'));

    r = clean(com, 'com-chapter-rebirth-644.html');
    assert.strictEqual(r.removed.find(x => x.reason === 'titulo').text, 'Chapter 644: Chapter 643: Completely Different');
    assert.strictEqual(r.texts.length, 7);

    r = clean(com, 'com-chapter-rtw-1501.html');
    assert.strictEqual(r.removed.find(x => x.reason === 'titulo').text, '1501 Release That Witch: Side Story (Part 3)');
    assert.strictEqual(r.texts[0], 'The return journey was abnormally smooth.');

    r = clean(com, 'com-chapter-coiling-b2c1.html');
    assert.strictEqual(r.removed.find(x => x.reason === 'titulo').text, 'Book 2, Growing Up, Chapter 1 – Magical Beast, Shadowmouse');

    r = clean(com, 'com-chapter-gfn-2131.html');
    assert.strictEqual(r.removed.find(x => x.reason === 'titulo').text, 'Chapter 2131: Could You Be More Childish? (2)');

    r = clean(com, 'com-chapter-supreme-magus-1444.html');
    assert.strictEqual(r.texts.length, 6, 'texto solto só com ZWSP não vira parágrafo');
    assert(!r.removed.some(x => x.reason === 'titulo'), 'capítulo sem título repetido: nada removido como título');

    for (const file of fs.readdirSync(FIX).filter(f => /^com-chapter-/.test(f))) {
        const { html, texts } = clean(com, file);
        assert(!JUNK.test(html), `${file}: sobrou lixo`);
        assert(!/<iframe|<script|<div|<h\d/i.test(html), `${file}: sobrou tag`);
        assert(texts.length > 0, `${file}: vazio`);
    }
});

test('limpeza .net: marca d\'água ReadReadNovelFullonline, tags vazadas, promo de tradutor, slots', () => {
    let r = clean(net, 'net-chapter-tbate-172.html');
    assert(r.removed.some(x => x.text === '*** You are reading on https://ReadReadNovelFullonline.com ***'));
    assert(r.texts.some(t => t.startsWith('Two silvers? For a dingy room up here in Ashber? I couldn’t')), '<i> literal removido, texto mantido');
    assert.strictEqual(r.texts.length, 17);

    r = clean(net, 'net-chapter-dmwg-1181.html');
    assert.deepStrictEqual(r.texts, [
        '“The array has already been repaired. Let’s go to Tianji Mountain.”',
        'Jiang Chen closed the gates of the palace and was ready to head for Tianji Mountain.',
    ]);
    assert.strictEqual(r.removed.filter(x => x.reason === 'marca-dagua').length, 7);
    assert(r.removed.some(x => x.reason === 'cabecalho-orfao' && x.text === 'Note:'));

    r = clean(net, 'net-chapter-coiling-afterword.html');
    assert.strictEqual(r.removed.find(x => x.reason === 'titulo').text, 'RWX’s Afterword');
    assert.strictEqual(r.texts[r.texts.length - 1], '3:00 PM of November 24, 2015.');

    r = clean(net, 'net-chapter-date-with-faet.html');
    assert.strictEqual(r.texts[0], '=::= Tegan\'s PoV =::=', 'cabeçalho de PoV é história, não título');
    assert.strictEqual(r.removed.length, 0);

    r = clean(net, 'net-chapter-trial-marriage-461.html');
    assert.deepStrictEqual(r.removed.map(x => x.text), ['Translator: Yunyi Editor: Yunyi']);

    r = clean(net, 'net-chapter-hogwarts-632.html');
    assert.strictEqual(r.removed.length, 0, 'regra CSS nth-last-child(0) não casa nada');
    assert.strictEqual(r.texts[r.texts.length - 1], 'To build an unrivalled legacy, the diligent Emperor of Magic keeps striving!', 'última linha igual ao título fica (só o 1º parágrafo é checado)');

    for (const file of fs.readdirSync(FIX).filter(f => /^net-chapter-/.test(f))) {
        const { html } = clean(net, file);
        assert(!JUNK.test(html), `${file}: sobrou lixo`);
        assert(!/<iframe|<script|<ins|<div/i.test(html), `${file}: sobrou tag`);
    }
});

test('limpeza: parágrafo escondido por CSS da própria página é removido', () => {
    const html = `<html><head><style>.m-read .txt p:nth-last-child(2){position:absolute;left:-9999px;}</style></head><body>
        <div class="m-read"><div class="txt"><div id="chapter-content"><p>Um.</p><p>Dois.</p><p>Três.</p><p>Quatro.</p><p>Five n0vel.fuII hidden</p><p>Seis.</p></div></div></div></body></html>`;
    const $ = cheerio.load(html);
    const r = H.cleanChapterContent($, $('#chapter-content'), { title: 'Chapter 9: X', name: 'X', number: 9 });
    assert.deepStrictEqual(r.blocks.map(b => b.text), ['Um.', 'Dois.', 'Três.', 'Quatro.', 'Seis.']);
    assert.strictEqual(r.removed[0].reason, 'css-oculto');
});

test('limpeza: padrões de marca d\'água e falsos positivos', () => {
    for (const junk of [
        'If you find any errors ( broken links, non-standard content, etc.. ), Please let us know < report chapter > so we can fix it as soon as possible.',
        'Find authorized novels in Webnovel, faster updates, better experience, Please click www.webnovel.com for visiting.',
        'This chapter is updated by novelfull.com',
        'Tip: You can use left, right, A and D keyboard keys to browse between chapters.',
        'Read latest chapters at n0vel.full',
        'The source of this content is nov(e)lfull',
        '*** You are reading on https://ReadReadNovelFullonline.com ***',
        'Be sure to support us in Patreon if you are able to!',
    ]) assert(H.isJunkLine(H.cleanText(junk)), junk);
    for (const story of [
        'It was a novel full of surprises, she thought.',
        'He opened the webnovel app and sighed.',
        '“Read the report chapter by chapter,” the elder said.',
        'Patreon? What is that? the old man asked, confused by the strange word that the youth had shouted.',
    ]) assert(!H.isJunkLine(story), story);
    // Título: só quando é claramente o título.
    assert(H.isHeadingBlock('Chapter 3: The Test', { title: 'Chapter 3 - The Test', name: 'The Test', number: 3 }));
    assert(!H.isHeadingBlock('3 days later, he woke up.', { title: 'Chapter 3', name: 'Chapter 3', number: 3 }));
    assert(!H.isHeadingBlock('Silence.', { title: 'Chapter 5: Silence', name: 'Silence', number: 5 }));
    assert(H.isHeadingBlock('Do You Like My Brother?', { title: 'Chapter 574: Do You Like My Brother?', name: 'Do You Like My Brother?', number: 574 }));
    assert(!H.isHeadingBlock('Chapter 12 was the hardest exam, he recalled bitterly.', { title: 'Chapter 13', name: 'Chapter 13', number: 13 }));
});

// ---------------------------------------------------------------------------------------------
// Rotas com HTTP trocado por fixtures
test('downloadChapterBody: saída no formato do mvlempyr e erros claros', async () => {
    const provider = Object.create(com);
    stubFetch(provider, [[/chapter-467/, read('com-chapter-lotm-467.html')], [/vazio/, '<div id="chapter-content"><p>If you find any errors ( x ), Please let us know < report chapter > so we can fix it as soon as possible.</p></div>'], [/sem-container/, '<html><body><p>nada</p></body></html>']]);
    const { content } = await provider.downloadChapterBody('http://www.novelfull.com/lord-of-the-mysteries/chapter-467-the-delayed-response.html?x=1');
    assert(!content.includes('"') && !content.includes('\n'));
    assert.strictEqual((content.match(/<p>/g) || []).length, 7);
    assert(content.startsWith('<p>The iron-black coffin'));
    await assert.rejects(provider.downloadChapterBody('https://novelfull.com/a/sem-container.html'), /Conteúdo do capítulo não encontrado/);
    await assert.rejects(provider.downloadChapterBody('https://novelfull.com/a/vazio.html'), /Capítulo vazio depois da limpeza/);
});

test('readNovelInfo .com: ajax-chapter-option conferido com a página 1 (1 página)', async () => {
    const provider = Object.create(com);
    const $ = cheerio.load(read('com-novel-renegade-immortal.html'));
    $('ul.pagination').remove(); // obra de 1 página -> 9 capítulos do ajax cabem
    const calls = stubFetch(provider, [
        ['https://novelfull.com/renegade-immortal.html', $.html()],
        ['https://novelfull.com/ajax-chapter-option?novelId=149', read('com-ajax-chapter-option.html')],
    ]);
    const info = await provider.readNovelInfo('https://www.novelfull.com/renegade-immortal.html?page=2');
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(info.chapterListMethod, 'ajax-chapter-option');
    assert.strictEqual(info.chapters, 9);
    assert.strictEqual(info.volumes, 1);
    assert.deepStrictEqual(info.titles, ['Renegade Immortal', 'R.I', 'Tiên Nghịch', 'Xian Ni', '仙逆']);
    assert.deepStrictEqual(info.author, ['Er Gen', '耳根']);
    assert.strictEqual(info.data[0].name, 'Chapters');
    const last = info.data[0].chapters[8];
    assert.deepStrictEqual([last.capitulo, last.name, last.index, last.volume], ['Chapter 2088.01', 'Postscript', 2088.01, null]);
    for (const key of ['title', 'coverUrl', 'author', 'titles', 'genres', 'synopsis', 'status', 'chapters', 'volumes', 'data']) assert(key in info, key);
});

test('readNovelInfo .com: ajax inconsistente cai pra paginação', async () => {
    const provider = Object.create(com);
    const html = read('com-novel-renegade-immortal.html'); // diz 42 páginas, ajax só tem 9
    const calls = stubFetch(provider, [
        ['https://novelfull.com/renegade-immortal.html', html],
        [/ajax-chapter-option/, read('com-ajax-chapter-option.html')],
        [/renegade-immortal\.html\?page=\d+$/, '<div id="list-chapter"><ul class="list-chapter"></ul></div>'],
    ]);
    const info = await provider.readNovelInfo('https://novelfull.com/renegade-immortal.html');
    assert.strictEqual(info.chapterListMethod, 'paginacao');
    assert(info.notes.some(n => /ajax-chapter-option descartado/.test(n)));
    assert.strictEqual(calls.filter(u => /\?page=/.test(u)).length, 41);
});

test('readNovelInfo .net: só paginação (robots proíbe /ajax-), aviso se a contagem não bate', async () => {
    const provider = Object.create(net);
    const calls = stubFetch(provider, [
        ['https://novelfull.net/coiling-dragon.html', read('net-novel-coiling-dragon.html')],
        [/coiling-dragon\.html\?page=\d+$/, '<ul id="idData"></ul>'],
    ]);
    const info = await provider.readNovelInfo('https://novelfull.net/coiling-dragon/chapter-1-early-morning-at-a-township.html');
    assert(!calls.some(u => /ajax/.test(u)), 'não pode chamar /ajax- no .net');
    assert.strictEqual(calls.length, 21);
    assert.strictEqual(info.chapterListMethod, 'paginacao');
    assert.strictEqual(info.chapters, 40);
    assert.deepStrictEqual(info.data.map(v => v.name), ['Book 1', 'Book 2']);
    assert(info.notes.some(n => /a página da obra diz 808/.test(n)));
});

test('search .net: catálogo do sitemap (robots proíbe /search), vazio = latest', async () => {
    const provider = Object.create(net);
    provider.catalog = null;
    provider.catalogPromise = null;
    const calls = stubFetch(provider, [
        ['https://novelfull.net/sitemap.xml', '<sitemapindex><sitemap><loc>https://novelfull.net/sitemap-reviewed-1.xml</loc></sitemap><sitemap><loc>https://evil.example/x.xml</loc></sitemap></sitemapindex>'],
        ['https://novelfull.net/sitemap-reviewed-1.xml', read('net-sitemap-1.xml')],
        ['https://novelfull.net/latest-release-novel', read('net-latest.html')],
    ]);
    const found = await provider.searchNovel("Let's Squander");
    assert.deepStrictEqual(found, [{ url: 'https://novelfull.net/lets-squander-a-billion-first.html', title: 'Lets Squander A Billion First', imageUrl: null, chapter: null, titleFromSlug: true }]);
    const martial = await provider.searchNovel('martial god');
    assert(martial.length >= 1 && martial[0].url === 'https://novelfull.net/martial-god-asura.html');
    assert(!(await provider.searchNovel('action')).some(r => /genre/.test(r.url)));
    assert(!calls.some(u => /\/search/.test(u) || /evil/.test(u)));
    assert.strictEqual(calls.filter(u => /sitemap/.test(u)).length, 2, 'catálogo fica em memória');
    const latest = await provider.searchNovel('');
    assert.strictEqual(latest.length, 3);
});

test('search/latest .com: busca do site com paginação limitada, vazio = latest', async () => {
    const provider = Object.create(com);
    const calls = stubFetch(provider, [
        [/\/search\?keyword=martial(&page=\d)?$/, read('com-search-martial.html')],
        ['https://novelfull.com/latest-release-novel', read('com-latest.html')],
    ]);
    const results = await provider.searchNovel('  martial ');
    assert.strictEqual(results.length, 3);
    assert.strictEqual(calls[0], 'https://novelfull.com/search?keyword=martial');
    const empty = await provider.searchNovel('');
    assert.strictEqual(empty.length, 3);
    const latest = await provider.getLatestReleases();
    assert.deepStrictEqual(Object.keys(latest[0]).sort(), ['chapter', 'imageUrl', 'title', 'url']);
});

// ---------------------------------------------------------------------------------------------
// HTTP: retry, 429, desafio, limitador
test('fetchText: retry em 5xx, Retry-After em 429, sem retry em 404/desafio', async () => {
    const provider = Object.create(com);
    provider.limiter = new H.RequestLimiter({ concurrency: 2, minIntervalMs: 0 });
    let queue = [
        { status: 502, headers: {}, data: 'bad gateway' },
        { status: 429, headers: { 'retry-after': '1' }, data: '' },
        { status: 200, headers: {}, data: 'ok' },
    ];
    let count = 0;
    provider.httpGet = async () => { count++; return queue.shift(); };
    assert.strictEqual(await provider.fetchText('https://novelfull.com/x.html'), 'ok');
    assert.strictEqual(count, 3);

    count = 0;
    queue = [{ status: 404, headers: {}, data: '' }];
    await assert.rejects(provider.fetchText('https://novelfull.com/y.html'), /404/);
    assert.strictEqual(count, 1);

    count = 0;
    queue = [{ status: 403, headers: { 'cf-mitigated': 'challenge' }, data: '<title>Just a moment...</title>' }];
    await assert.rejects(provider.fetchText('https://novelfull.com/z.html'), /Cloudflare/);
    assert.strictEqual(count, 1);
});

test('RequestLimiter: no máximo N requisições simultâneas', async () => {
    const limiter = new H.RequestLimiter({ concurrency: 2, minIntervalMs: 5 });
    let active = 0;
    let peak = 0;
    const job = () => limiter.schedule(async () => {
        active++; peak = Math.max(peak, active);
        await new Promise(r => setTimeout(r, 20));
        active--;
    });
    await Promise.all([job(), job(), job(), job(), job()]);
    assert.strictEqual(peak, 2);
});

// ---------------------------------------------------------------------------------------------
// --live: poucas requisições reais por domínio
if (LIVE) {
    const liveCheck = async (provider, novelUrl, expectMin) => {
        const info = await provider.readNovelInfo(novelUrl);
        const chapters = flat(info);
        assertIndexInvariants(chapters, `live ${provider.name}`);
        assert(chapters.length >= expectMin, `${provider.name}: só ${chapters.length} capítulos`);
        assert(info.title && info.coverUrl && info.synopsis, `${provider.name}: info incompleta`);
        const body = await provider.downloadChapterBody(chapters[0].url);
        assert(!JUNK.test(body.content), `${provider.name}: lixo no capítulo 1`);
        const paragraphs = (body.content.match(/<p>/g) || []).length;
        assert(paragraphs > 5, `${provider.name}: poucos parágrafos (${paragraphs})`);
        const latest = await provider.getLatestReleases();
        assert(latest.length >= 10 && latest.every(i => i.url.startsWith(provider.baseUrl) && i.title));
        const search = await provider.searchNovel('martial');
        assert(search.length > 0 && search.every(i => i.url.startsWith(provider.baseUrl)));
        console.log(`  live ${provider.name}: ${info.title} = ${chapters.length} capítulos (${info.chapterListMethod}/${info.indexMode}), cap. 1 com ${paragraphs} parágrafos, latest ${latest.length}, busca "martial" ${search.length}`);
    };
    test('live novelfull.com', () => liveCheck(com, 'https://novelfull.com/tensei-shitara-slime-datta-ken-wn.html', 417));
    test('live novelfull.net', () => liveCheck(net, 'https://novelfull.net/mo-qius-immortal-fate.html', 70));
}

(async () => {
    let failed = 0;
    for (const { name, fn } of tests) {
        try {
            await fn();
            console.log(`ok - ${name}`);
        } catch (error) {
            failed++;
            console.log(`FALHOU - ${name}\n  ${error.stack}`);
        }
    }
    console.log(`\n${tests.length - failed}/${tests.length} testes ok`);
    process.exit(failed ? 1 : 0);
})();
