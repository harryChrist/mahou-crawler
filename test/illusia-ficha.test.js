// Uso: node test/illusia-ficha.test.js          (offline, só fixtures de test/fixtures/illusia)
//      node test/illusia-ficha.test.js --live   (offline + 2 requests reais à Illusia, 8 s entre elas)
// Fixtures: páginas reais de obra da Illusia (layout "illusia-single-story", dez/2026), aparadas
// para poucos capítulos. Conferem a ficha: título, capa, sinopse, autor original separado dos
// tradutores, gêneros sem nacionalidade nem tags, status e classificação.
require('module-alias/register');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const axios = require('axios');
const provider = require('../src/source/ptbr/illusia');

const FIX = path.join(__dirname, 'fixtures', 'illusia');
const LIVE = process.argv.includes('--live');
const realGet = axios.get;

const CASOS = [
    {
        url: 'https://illusia.com.br/story/ativei-o-painel-de-ocultismo/',
        fixture: 'story-ativei-o-painel-de-ocultismo.html',
        title: 'Ativei o Painel de Ocultismo',
        coverUrl: 'https://illusia.com.br/wp-content/uploads/2026/08/capa-illusia-ativei-o-painel-de-ocultismo-5-scaled.webp',
        author: ['Autumn Clouds in the Rain'],
        translators: ['Douglas_M'],
        credits: { 'Tradução': ['Douglas_M'], Capa: ['Vinigo'] },
        genres: ['Ação', 'Fantasia', 'Filosófico', 'Histórico', 'Mistério', 'Sobrenatural'],
        tagsTem: ['Protagonista Masculino', 'Sistema', 'Múltiplos Reinos'],
        nationality: 'Chinesa',
        status: 'Ativa',
        statusCode: 'Ongoing',
        ageRating: 'Livre',
        adult: false,
        synopsisComeca: 'Na Era do Vapor, a racionalidade e o ocultismo caminham lado a lado.\n\nQuanto mais se sabe',
        synopsisTermina: 'Por meio disso realiza-se o milagre do Uno.',
    },
    {
        url: 'https://illusia.com.br/story/ddc-debaixo-do-carvalho/',
        fixture: 'story-ddc-debaixo-do-carvalho.html',
        title: 'Debaixo do Carvalho',
        coverUrl: 'https://illusia.com.br/wp-content/uploads/2024/11/capa-illusia-debaixo-do-carvalho.webp',
        author: ['Suji Kim'],
        translators: ['Babi.Bia'],
        credits: { 'Tradução': ['Babi.Bia'], Capa: ['Babi.Bia'] },
        genres: ['Drama', 'Fantasia', 'Histórico', 'Romance'],
        tagsTem: ['Adulto', 'Protagonista Feminina'],
        nationality: 'Coreana',
        status: 'Concluída',
        statusCode: 'Completed',
        ageRating: 'Explícito',
        adult: true,
        synopsisComeca: 'Lady Maximilian é filha do poderoso Duque Croyso',
        synopsisTermina: 'e descobrirá que é tudo menos incapaz.',
    },
];

// Conferências que valem para a página real e para a fixture
function conferirFicha(r, c, origem) {
    const msg = (campo) => `${origem} ${c.fixture}: ${campo}`;
    assert.strictEqual(r.title, c.title, msg('title'));
    assert.deepStrictEqual(r.titles, [c.title], msg('titles'));
    assert.strictEqual(r.coverUrl, c.coverUrl, msg('coverUrl'));
    assert.deepStrictEqual(r.author, c.author, msg('author só o original'));
    assert.deepStrictEqual(r.translators, c.translators, msg('translators'));
    assert.deepStrictEqual(r.credits, c.credits, msg('credits'));
    assert.deepStrictEqual(r.genres, c.genres, msg('genres'));
    assert(!r.genres.includes(c.nationality), msg('nacionalidade fora dos gêneros'));
    for (const t of c.tagsTem) {
        assert(r.tags.includes(t), msg(`tag ${t}`));
        assert(!r.genres.includes(t), msg(`tag ${t} fora dos gêneros`));
    }
    assert.strictEqual(r.nationality, c.nationality, msg('nationality'));
    assert.strictEqual(r.status, c.status, msg('status'));
    assert.strictEqual(r.statusCode, c.statusCode, msg('statusCode'));
    assert.strictEqual(r.type, 'Novel', msg('type'));
    assert.strictEqual(r.ageRating, c.ageRating, msg('ageRating'));
    assert.strictEqual(r.adult, c.adult, msg('adult'));
    assert(r.synopsis.startsWith(c.synopsisComeca), msg('synopsis início'));
    assert(r.synopsis.endsWith(c.synopsisTermina), msg('synopsis fim'));
    assert(!/\n{3,}|^\s|\s$|<[a-z]/i.test(r.synopsis), msg('synopsis sem HTML, sobras ou linhas vazias extras'));
    assert(r.chapters > 0 && r.data.length === r.volumes, msg('capítulos'));
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

for (const c of CASOS) {
    test(`ficha offline: ${c.fixture}`, async () => {
        const html = fs.readFileSync(path.join(FIX, c.fixture), 'utf8');
        axios.get = async (url) => {
            if (url !== c.url) throw new Error(`teste offline: request inesperado ${url}`);
            return { data: html, status: 200, headers: {} };
        };
        const r = await provider.readNovelInfo(c.url);
        conferirFicha(r, c, 'fixture');
    });
}

test('layout antigo sem créditos: não mistura tradutor no autor', async () => {
    axios.get = async () => ({
        data: '<meta property="og:title" content="Obra X"><div class="story__identity-meta">por <a class="author">Autor A</a></div>'
            + '<div class="story__summary"><p>Um.</p><p></p><p>Dois<br>linhas</p></div><a class="author">Tradutor B</a>',
    });
    const r = await provider.readNovelInfo('https://illusia.com.br/story/x/');
    assert.strictEqual(r.title, 'Obra X');
    assert.deepStrictEqual(r.author, ['Autor A']);
    assert.strictEqual(r.synopsis, 'Um.\n\nDois\nlinhas');
    assert.deepStrictEqual(r.genres, []);
    assert.strictEqual(r.status, '');
});

if (LIVE) {
    for (const [i, c] of CASOS.entries()) {
        test(`ficha ao vivo: ${c.url}`, async () => {
            if (i > 0) await new Promise((ok) => setTimeout(ok, 8000));
            axios.get = realGet;
            const r = await provider.readNovelInfo(c.url);
            // status, capa e tags podem mudar no site; o resto é estável
            conferirFicha({ ...r, status: c.status, statusCode: c.statusCode, coverUrl: c.coverUrl, tags: [...r.tags, ...c.tagsTem] }, c, 'ao vivo');
            assert(/^https:\/\/illusia\.com\.br\/wp-content\/uploads\/.+\.(webp|jpe?g|png)$/.test(r.coverUrl), 'ao vivo: coverUrl');
            assert(r.status && r.statusCode, 'ao vivo: status');
            process.stdout.write(`   ao vivo: ${r.title} | ${r.chapters} caps | ${r.status} | ${r.genres.join(', ')}\n`);
        });
    }
}

(async () => {
    const log = console.log;
    let falhas = 0;
    for (const t of tests) {
        // o provider é falante (console.log da lista); só o resultado do teste aparece
        console.log = () => {};
        console.debug = () => {};
        try {
            await t.fn();
            console.log = log;
            log(`ok   ${t.name}`);
        } catch (e) {
            console.log = log;
            falhas++;
            log(`FALHA ${t.name}\n      ${e.message}`);
        }
    }
    axios.get = realGet;
    log(`\n${tests.length - falhas}/${tests.length} ok`);
    process.exitCode = falhas ? 1 : 0;
})();
