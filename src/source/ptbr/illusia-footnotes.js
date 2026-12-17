// Notas de rodapé do Illusia (plugin illusia-fn) para o formato do Mahou.
//
// No Illusia a nota vem como <sup class="illusia-fn-sup"><a class="illusia-fn-ref" href="#fn-..."> no texto
// e, no fim do #chapter-content, <aside class="illusia-fn-container"><ol><li id="fn-..."> com um backlink.
// O leitor do Mahou só renderiza o HTML sanitizado, sem JS, e divide o capítulo em </p>:
// âncoras #fn-... não funcionam e <aside>/<ol> no fim quebram a divisão. Por isso:
//   - a nota boa vira "[N]" em texto simples no lugar do <sup> e um parágrafo "[N] - texto" no fim
//     (mesmo formato "[1] - Explicação" que os prompts de tradução do Mahou já usam);
//   - recado interno do Illusia (obra concluída, hiato, apoio, discord...) é removido junto com o <sup>;
//   - nota duvidosa é mantida e devolvida em `revisar` para o Revisor decidir.

const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

// Recado da plataforma/obra: remove a nota. Sem acento (o texto é normalizado antes).
const META_FORTE = [
    /\bconcluid[ao]s?\b/, /\bhiato\b/, /\bapoi(e|em|a|ar|o)\b/, /\bdiscord\b/, /\bpatreon\b/, /\bko-?fi\b/,
    /\bapoia\.se\b/, /\bpix\b/, /\bdoa(cao|coes|r)\b/, /\batualizac(ao|oes)\b/, /\billusia\b/,
    /\btraducao (parada|pausada|atrasada)\b/, /\bdemorando (pra|para) (soltar|lancar|postar)/,
    /\bnovos capitulos\b/, /\bcapitulos (novos|atrasados|extras)\b/, /\bsoltar (os )?capitulos\b/,
    /\ba obra (nao|ainda|esta|ta|fica|entra|foi|sera)\b/, /\b(nessa|nesta|essa|esta) obra\b/,
];
const META_FORTE_RE = META_FORTE;

// Sinais fracos: mantém a nota, mas marca para o Revisor.
const META_FRACO_RE = [
    /\bobra\b/, /\bcapitulos?\b/, /\bsite\b/, /\bplataforma\b/, /\bgrupo\b/, /\bleitor(es)?\b/, /\bpessoal\b/,
    /\bautor(a)?\b/, /\btradutor(a)?\b/, /https?:\/\//, /\bkkk+/, /\bscan\b/,
];

function classificarNota(texto) {
    const t = norm(texto);
    if (!t.trim()) return { acao: 'remover', motivo: 'vazia' };
    const forte = META_FORTE_RE.find((r) => r.test(t));
    if (forte) return { acao: 'remover', motivo: `recado da plataforma (${forte.source})` };
    const fraco = META_FRACO_RE.find((r) => r.test(t));
    if (fraco) return { acao: 'manter', revisar: true, motivo: `sinal fraco (${fraco.source})` };
    return { acao: 'manter' };
}

/**
 * Converte as notas dentro do cheerio `$` (já carregado). Altera o DOM e devolve o resumo.
 * Chamar antes de ler $('#chapter-content').html().
 */
function processarNotasIllusia($) {
    const resumo = { total: 0, mantidas: 0, removidas: 0, revisar: [], removidasTextos: [] };
    const container = $('#chapter-content');
    const itens = container.find('aside.illusia-fn-container li.illusia-fn-item');
    const porId = {};
    itens.each((_, li) => {
        const $li = $(li);
        const texto = $li.find('.illusia-fn-content').first().text().replace(/\s+/g, ' ').trim();
        porId[$li.attr('id')] = texto;
    });

    const mantidas = [];
    container.find('sup.illusia-fn-sup').each((_, sup) => {
        const $sup = $(sup);
        const href = ($sup.find('a.illusia-fn-ref').attr('href') || '').replace(/^#/, '');
        const texto = porId[href] ?? $sup.find('a.illusia-fn-ref').attr('title') ?? '';
        const c = classificarNota(texto);
        resumo.total++;
        if (c.acao === 'remover') {
            resumo.removidas++;
            resumo.removidasTextos.push(texto);
            $sup.remove();
            return;
        }
        mantidas.push(texto);
        resumo.mantidas++;
        if (c.revisar) resumo.revisar.push({ n: mantidas.length, texto, motivo: c.motivo });
        $sup.replaceWith(`[${mantidas.length}]`);
    });

    // Container de notas sempre sai (inclusive notas órfãs sem <sup>)
    container.find('aside.illusia-fn-container').remove();

    if (mantidas.length) {
        const $fim = container.find('.chapter-formatting').first().length ? container.find('.chapter-formatting').first() : container;
        mantidas.forEach((texto, i) => {
            const $p = $('<p></p>');
            $p.text(`[${i + 1}] - ${texto}`);
            $fim.append($p);
        });
    }
    return resumo;
}

module.exports = { processarNotasIllusia, classificarNota };
