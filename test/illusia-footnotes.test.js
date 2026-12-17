// Uso: node test/illusia-footnotes.test.js <pasta com cap-45-1075.html e cap-645-345.html>
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const cheerio = require('cheerio');
const { processarNotasIllusia, classificarNota } = require('../src/source/ptbr/illusia-footnotes');

const dir = process.argv[2] || '/var/lib/openbot/OpenBot/Agents/agent-39934c16-9d90-46ba-b132-33fd39d59b9e/tmp-illusia/aud';
const run = (f) => {
    const $ = cheerio.load(fs.readFileSync(path.join(dir, f), 'utf8'));
    const antes = $('#chapter-content p').length;
    const r = processarNotasIllusia($);
    return { $, r, html: $('#chapter-content').html(), antes };
};

// #45 cap 1075: recado interno, nota e marcador somem
let o = run('cap-45-1075.html');
assert.deepStrictEqual([o.r.total, o.r.mantidas, o.r.removidas], [1, 0, 1]);
assert(!/illusia-fn|fn-ref|hiato|<sup|<aside/.test(o.html), '45: sobrou nota/âncora');
assert.strictEqual(o.$('#chapter-content p').length, o.antes, '45: parágrafos mudaram');
assert(!/\[1\]/.test(o.html));

// #645 cap 345: nota de tradutor fica como [1] + parágrafo no fim
o = run('cap-645-345.html');
assert.deepStrictEqual([o.r.total, o.r.mantidas, o.r.removidas, o.r.revisar.length], [1, 1, 0, 0]);
assert(!/illusia-fn|fn-ref|href="#fn|<sup|<aside|<ol/.test(o.html), '645: sobrou âncora/estrutura');
assert(/marca de purificador/.test(o.html));
assert(/\[1\]\./.test(o.html), '645: marcador [1] no texto');
const ps = o.$('#chapter-content p');
assert.strictEqual(ps.length, o.antes + 1);
assert.strictEqual(ps.last().text(), '[1] - Parece ser uma espécie de marca de purificador.');

// classificação
for (const t of ['A obra não esta concluída ainda', 'Apoie no Discord', 'Tradução parada, o autor ta demorando pra soltar os capitulos', 'Atualização amanhã']) {
    assert.strictEqual(classificarNota(t).acao, 'remover', t);
}
for (const t of ['Parece ser uma espécie de marca de purificador.', 'Jogo de palavras: "sol" e "sul" soam parecido.']) {
    const c = classificarNota(t); assert(c.acao === 'manter' && !c.revisar, t);
}
for (const t of ['Nesta cena o autor faz referência a outro livro.', 'Veja https://exemplo.com']) {
    const c = classificarNota(t); assert(c.acao === 'manter' && c.revisar, t);
}
console.log('ok');
