// Limpeza de cores do HTML de capítulo, para todos os provedores (pedido do dono, 19/12: "isso é
// padrão da illusia mas não nosso, a gente só mantem o texto padrão"). Origem: leitores viram fundo
// amarelo no #771 por causa de <mark class="has-inline-color ..."> do WordPress; o leitor não tem
// CSS para <mark> e o navegador pinta de amarelo.
//
// Aplicada na rota /chapter-content DEPOIS do cache (vale também para o que já estava em cache), e
// assim cobre o autosync do painel, que lê o conteúdo direto daqui. Mesma regra de
// mahou-reader/scripts/provider-sync/lib/limpar-cores.mjs (manter as duas iguais).
//
// O que faz (só isso; o resto do HTML fica byte a byte igual):
//   - tira <mark ...> e </mark>, mantendo o texto de dentro;
//   - nos style (e data-mce-style, sobra do TinyMCE): remove color, background e background-color
//     (apaga o atributo se ficar vazio);
//   - nas class: remove has-*-color, has-*-background-color, has-inline-color, has-background e
//     has-*-gradient-background (apaga a class se ficar vazia);
//   - remove os atributos antigos de cor: color em <font> e bgcolor em qualquer tag;
//   - <span> e <font> que ficarem sem nenhum atributo DEPOIS da limpeza viram texto (tira a tag e o
//     fechamento dela). Os que já vinham sem atributo da fonte ficam como estão.
// Mantém negrito, itálico, tabelas, imagens, alinhamento (text-align, has-text-align-*), tamanhos etc.
// O texto visível não muda: só saem tags e atributos.

const TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const ATTR_RE = /([^\s"'>\/=]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/g;
const STYLE_FORA = new Set(['color', 'background', 'background-color']);
const CLASSE_FORA = (c) => /^has-[\w-]*-color$/i.test(c) || /^has-background$/i.test(c) || /^has-[\w-]*-gradient-background$/i.test(c);
const VIRA_TEXTO = new Set(['span', 'font']);

function limparAtributos(tag, attrStr) {
    const attrs = [];
    let m;
    ATTR_RE.lastIndex = 0;
    while ((m = ATTR_RE.exec(attrStr))) attrs.push({ raw: m[0], nome: m[1].toLowerCase(), valor: m[2] });
    let mudou = false;
    const ficam = [];
    for (const a of attrs) {
        if (a.nome === 'bgcolor' || (a.nome === 'color' && tag === 'font')) { mudou = true; continue; }
        const ehStyle = a.nome === 'style' || a.nome === 'data-mce-style';
        if ((ehStyle || a.nome === 'class') && a.valor !== undefined) {
            const aspas = /^["']/.test(a.valor) ? a.valor[0] : '';
            const v = aspas ? a.valor.slice(1, -1) : a.valor;
            let novo;
            if (ehStyle) {
                const decl = v.split(';').map(d => d.trim()).filter(Boolean);
                const fica = decl.filter(d => !STYLE_FORA.has(d.split(':')[0].trim().toLowerCase()));
                if (fica.length === decl.length) { ficam.push(a.raw); continue; }
                novo = fica.join('; ') + (fica.length && /;\s*$/.test(v) ? ';' : '');
            } else {
                const cls = v.split(/\s+/).filter(Boolean);
                const fica = cls.filter(c => !CLASSE_FORA(c));
                if (fica.length === cls.length) { ficam.push(a.raw); continue; }
                novo = fica.join(' ');
            }
            mudou = true;
            if (novo) ficam.push(`${a.nome}=${aspas || '"'}${novo}${aspas || '"'}`);
            continue;
        }
        ficam.push(a.raw);
    }
    return { mudou, ficam };
}

/**
 * @param {string} html
 * @returns {{ html: string, mudou: boolean, contagem: { mark: number, atributos: number, viraramTexto: number } }}
 */
function limparCoresDetalhado(html) {
    const src = String(html ?? '');
    const contagem = { mark: 0, atributos: 0, viraramTexto: 0 };
    if (!/<mark\b|color|background/i.test(src)) return { html: src, mudou: false, contagem };
    const pilha = { span: [], font: [] };
    const out = src.replace(TAG_RE, (tudo, fecha, nomeOrig, attrStr) => {
        const nome = nomeOrig.toLowerCase();
        if (nome === 'mark') { if (!fecha) contagem.mark++; return ''; }
        if (fecha) {
            if (VIRA_TEXTO.has(nome) && pilha[nome].length) return pilha[nome].pop() ? '' : tudo;
            return tudo;
        }
        const autoFecha = /\/\s*$/.test(attrStr);
        const { mudou, ficam } = limparAtributos(nome, attrStr);
        if (mudou) contagem.atributos++;
        if (VIRA_TEXTO.has(nome) && !autoFecha) {
            // só o span/font que PERDEU os atributos na limpeza; <span> que já vinha sem nada fica.
            const vira = mudou && ficam.length === 0;
            pilha[nome].push(vira);
            if (vira) { contagem.viraramTexto++; return ''; }
        }
        if (!mudou) return tudo;
        return `<${nomeOrig}${ficam.length ? ' ' + ficam.join(' ') : ''}${autoFecha ? ' /' : ''}>`;
    });
    return { html: out, mudou: out !== src, contagem };
}

const limparCores = (html) => limparCoresDetalhado(html).html;

module.exports = { limparCores, limparCoresDetalhado };
