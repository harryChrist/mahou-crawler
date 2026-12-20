// Uso: node --test test/limpar-cores.test.js   (offline)
// Limpeza de cores da rota /chapter-content (src/utils/limparCores.js). Mesmos casos do
// mahou-reader/scripts/provider-sync/limpar-cores.test.mjs: as duas cópias da regra devem dar o mesmo resultado.
const test = require('node:test');
const assert = require('node:assert/strict');
const { limparCores, limparCoresDetalhado } = require('../src/utils/limparCores');

const casos = [
    ['mark com classe de cor vira texto',
        '<p>Ele disse <mark class="has-inline-color has-vivid-red-color">PARE</mark> agora.</p>',
        '<p>Ele disse PARE agora.</p>'],
    ['mark com style e strong dentro',
        '<p><mark style="color:#0693e3" class="has-inline-color"><strong>[Sistema]</strong></mark></p>',
        '<p><strong>[Sistema]</strong></p>'],
    ['mark com background',
        "<p><mark style='background-color:rgba(0,0,0,0);color:#cf2e2e' class='has-inline-color'>x</mark></p>",
        '<p>x</p>'],
    ['style: tira só cor e fundo, mantém o resto',
        '<span style="font-weight: bold; color: #ff0000">A</span>',
        '<span style="font-weight: bold">A</span>'],
    ['span que fica sem atributo vira texto',
        '<p>a <span style="color:red">b</span> c</p>',
        '<p>a b c</p>'],
    ['span aninhado: só o de cor some',
        '<span style="font-size:20px">x <span style="color:red">y</span> z</span>',
        '<span style="font-size:20px">x y z</span>'],
    ['classes de cor/fundo saem, alinhamento fica',
        '<p class="has-text-align-center has-text-color has-vivid-red-color has-background has-pale-pink-background-color wp-block-paragraph">t</p>',
        '<p class="has-text-align-center wp-block-paragraph">t</p>'],
    ['class só de cor: atributo some',
        '<p class="has-text-color has-black-color" id="p1">t</p>',
        '<p id="p1">t</p>'],
    ['pre com fundo: style some, pre fica',
        '<pre class="wp-block-verse" style="background-color:#000000;color:#ffffff">v</pre>',
        '<pre class="wp-block-verse">v</pre>'],
    ['alinhamento em style fica',
        '<div style="text-align:center;background:#111">d</div>',
        '<div style="text-align:center">d</div>'],
    ['tabela e imagem intactas',
        '<table><tbody><tr><td style="text-align:right">1</td></tr></tbody></table><img src="/series/1/assets/V1-C1-0">',
        '<table><tbody><tr><td style="text-align:right">1</td></tr></tbody></table><img src="/series/1/assets/V1-C1-0">'],
    ['font color e bgcolor',
        '<td bgcolor="#ff0">a <font color="red">b</font> <font size="4" color="blue">c</font></td>',
        '<td>a b <font size="4">c</font></td>'],
    ['negrito e itálico intactos, aspas simples preservadas',
        "<p class='x'><strong>N</strong> <em>I</em> <b>B</b> <i>i</i></p>",
        "<p class='x'><strong>N</strong> <em>I</em> <b>B</b> <i>i</i></p>"],
    ['span que já vinha sem atributo fica; br self-closing intacto',
        '<p><span>a</span><br/>b <span>c <span style="color:red">d</span></span></p>',
        '<p><span>a</span><br/>b <span>c d</span></p>'],
    ['Central Novel (TinyMCE): data-mce-style com cor sai e o span vira texto',
        "<p><span style='color: #f1c40f' data-mce-style='color: #f1c40f;'>Ouro</span></p>",
        '<p>Ouro</p>'],
];

const txt = (h) => h.replace(/<[^>]*>/g, '');

test('limparCores: casos, texto visível igual e idempotência', () => {
    for (const [nome, entrada, esperado] of casos) {
        const saida = limparCores(entrada);
        assert.equal(saida, esperado, nome);
        assert.equal(txt(saida), txt(entrada), `texto mudou: ${nome}`);
        assert.equal(limparCores(saida), saida, `não idempotente: ${nome}`);
    }
});

test('limparCores: sem nada para limpar devolve a mesma string', () => {
    const limpo = '<p id="a" data-paragraph-id="1" class="wp-block-paragraph">Texto <strong>normal</strong>.</p>';
    assert.equal(limparCoresDetalhado(limpo).mudou, false);
    assert.equal(limparCores(limpo), limpo);
    assert.equal(limparCores(undefined), '');
});

test('limparCoresDetalhado: contagem', () => {
    const r = limparCoresDetalhado('<p><mark class="has-inline-color">a</mark> <span style="color:red">b</span></p>');
    assert.equal(r.mudou, true);
    assert.deepEqual(r.contagem, { mark: 1, atributos: 1, viraramTexto: 1 });
});
