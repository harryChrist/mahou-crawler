# FreeWebNovel (freewebnovel.com) — estudo e decisões do provider

Provider: `src/source/en/freewebnovel.js` (`name: 'freewebnovel'`, `baseUrl: https://freewebnovel.com`).
Testes: `test/freewebnovel.test.js` + `test/fixtures/freewebnovel/`.
Estudo feito em 20/12/2026, com requests sequenciais (≥ 1 s entre eles) e UA de Chrome desktop.
Amostra: página da obra, lista de capítulos (HTML e JSON), busca, lançamentos e **24 capítulos de
10 novels** (coreana, chinesas e inglesas; capítulos 1 e últimos). Motivo do provider: a obra #783
(*The Return of the Iron-blood Sword Hound*) só tem os capítulos 1–66 aqui; 67+ vêm do mvlempyr.

O catálogo é **só novel** (não há manga/manhwa), então não existe filtro de tipo como no RoliaScan.

## 1. Acesso: robots.txt, Cloudflare, transporte

- `robots.txt`: `User-agent: *` / `Disallow:` vazio → tudo liberado. Sitemap em `/sitemap.xml`
  (não usado).
- Cloudflare na frente. **Com o TLS do Node (axios) as páginas respondem 403 "Just a moment..."**
  (`cf-mitigated: challenge`) — página da obra, capítulo, `?ajax=chapters` e busca. Com o **curl do
  sistema** tudo responde 200. Mesmo caso do NovelFull (`src/template/NovelFullClassic.js`), então o
  provider usa o mesmo transporte: `execFile('curl', [...])`, sem shell, só `https` (inclusive em
  redirect: `--proto =https --proto-redir =https`), URL sempre montada a partir de `normalizeUrl`.
  Sem curl instalado o provider para com erro claro (não cai pro axios, que seria bloqueado).
- **Capas** (`/files/article/image/...`) passam pelo axios normalmente → `/api/image` funciona.
- Educação: intervalo mínimo de **1 s entre o início de requests** (instância inteira), lista de
  capítulos em sequência (sem paralelismo), timeout 20 s, nova tentativa com backoff (1 s, 2 s, 4 s)
  só em 5xx/erro de rede, 429 respeita `Retry-After` (teto 60 s), **403 / desafio para na hora**, 404
  vira "página não encontrada".
- Busca: o site grava o cookie `ss_search_delay` (Max-Age 3) → o provider espaça buscas em **3,5 s**.

## 2. Rotas do crawler → chamadas ao site (custo)

| Rota do crawler | Método | Chamadas ao site | Custo típico |
|---|---|---|---|
| `GET /api/search?type=freewebnovel&q=` | `searchNovel(q)` | `GET /search?keyword=<q>` | **1** (q vazio: `GET /sort/latest-release`, 1) |
| `GET /api/chapters?type=freewebnovel&url=` | `readNovelInfo(url)` | `GET /novel/<slug>` + `GET /novel/<slug>?ajax=chapters&page=N&pageSize=200` × ⌈total/200⌉ | 1 + ⌈total/200⌉: Sword Hound (493) = **4** (~3,5 s); 2860 capítulos = 16 |
| `GET /api/chapter-content?type=freewebnovel&url=&image=` | `downloadChapterBody` | `GET /novel/<slug>/chapter-N` | **1** |
| `GET /api/latest?type=freewebnovel` | `getLatestReleases()` | `GET /sort/latest-release` | **1** (20 obras) |
| `GET /api/image?url=` | genérico | a URL da capa | 1 por imagem |

Sem `type`, a rota acha o provider por `url.startsWith('https://freewebnovel.com')`.

## 3. Seletores e campos

### Página da obra — `/novel/<slug>`
- `h1.tit` = título (reserva: JSON-LD `Book.name`, depois `og:title` sem `| Free Web Novel`).
- Ficha em `.m-imgtxt .txt .item`: rótulo em `span[title]`, valor em `.right`:
  `Alternative names` (uma linha, separados por vírgula), `Author` (links), `Genre` (links),
  `Source` (ex.: Globurn), `Original Language` (ex.: "Korean Novel"), `Status` ("Completed"/"OnGoing").
- Sinopse: `.m-desc .txt .inner p` (parágrafos unidos com `\n\n`).
- Capa: `og:image` = `/files/article/image/<a>/<id>/<id>s.jpg` (o `.jpg` original; há também
  `/cache/cover-webp/...-w300.webp`, não usado).
- `#indexListPage`: `data-article-id`, `data-page-size="40"`, `data-total-page`, `data-total-chapters`.
- `#idData li a` = primeiros 40 capítulos (`href=/novel/<slug>/chapter-N`, `title="Chapter N: Nome"`).
  O outro `ul.ul-list5` é "últimos capítulos" (não usado).
- Os links de paginação do HTML estão quebrados (todos apontam pra mesma URL); o `indexlist.js` do
  site monta a lista por AJAX.

### Lista de capítulos — `GET /novel/<slug>?ajax=chapters&page=N&pageSize=200`
- Cabeçalho `X-Requested-With: XMLHttpRequest` (igual ao `indexlist.js`). Resposta
  `{code:200, html:'<li>…<a href title>…', page, pageSize, totalPage, totalChapters}`.
- `pageSize` acima de 200 é cortado (pedido de 1000 voltou 200).
- **Reserva**: se o JSON falhar (não-JSON, `code` ≠ 200, lista vazia), o provider usa as páginas HTML
  `?page=N` (`#idData`, 40 por página, verificado 41–80). Bloqueio/404 **não** cai pra reserva.

### Capítulo — `/novel/<slug>/chapter-N`
- Texto em `#article`: filhos diretos `<h4>` (título do capítulo, sai), `<p>` (texto com espaços nas
  pontas) e `div.reader-ad-skip.skiptranslate` (anúncio + scripts, sai).
- Nas 24 amostras: nenhuma tag inline dentro do `<p>`, nenhum texto solto, nenhuma marca d'água.
- Capítulo 493 da Sword Hound junta o final + "Side Story Chapter 1..5" (1193 parágrafos).
- O texto original às vezes traz `??` de codificação quebrada (cap. 247: "idea of ??how") — vem
  assim do site, não é erro nosso.

### Busca — `GET /search?keyword=<q>`
O formulário faz POST `keyword` em `/search` e o servidor responde **303** pra
`/search?keyword=...` — chamamos o GET direto. Cartões `.li-row`: `h3.tit a` (href/title),
`.pic img` (capa), `em.e1` (idioma), `a.chapter` (último capítulo: href `chapter-N`, `span.s2`
"Full" quando completa, `span.s1` "493 Chapters"). Sem paginação na amostra ("sword hound" = 2).

### Lançamentos — `GET /sort/latest-release`
20 cartões `.li-row` no mesmo formato da busca (páginas `/sort/latest-release/2`... não usadas).

## 4. Estratégia de index

- **index = número da URL** (`chapter-N`), estável entre coletas. Ordem crescente; buracos ficam
  buracos; URL sem `chapter-N` ou de outra obra vai pra `skippedList` (nunca inventamos número);
  número repetido: fica o primeiro.
- Nome: sai o prefixo "Chapter N:" (repetido: "Chapter 1: Chapter 1: X", "Chapter 1862: Chapter
  1857: X" → "X"; "Chapter 1 - 1 Lucky" → "Lucky"); sufixos como "[END]" ficam; pedido de voto
  "【…monthly tickets】" sai.
- **Numeração da Sword Hound**: o FWN fica **um atrás** do original a partir do 66 (FWN 66 = cap. 67
  do mvlempyr; FWN 488 = original 490). O provider NÃO corrige isso — mapear pro index do Mahou é
  trabalho do Sincronizador.

## 5. Limpeza do texto

Por parágrafo inteiro e com teto de tamanho (história nunca sai):
- topo: cabeçalho "Chapter N…"/"Prologue…" e créditos (até 4 primeiros parágrafos, ≤ 160 chars);
- cerca de código ` ``` ` (rebirth-in-famine cap. 1);
- recado do autor "New book "X" seeking favorites!" (só nos 3 primeiros/últimos, ≤ 200 chars);
- marca d'água do site / link solto / Patreon, Ko-fi, Discord (≤ 300 chars). O nome do site só conta
  junto ("freewebnovel"), soletrado ou com ".com" — "a free web novel" solto pode ser prosa.
- Notas de tradução ficam ("tl/n: 完 (finish)" no cap. 493), como nos outros providers.

Resultado nas 24 amostras: 2945 parágrafos, **2 removidos** (o recado e a cerca), 0 de história.

## 6. Testes

- `node test/freewebnovel.test.js` — 20 testes offline (fixtures reais aparadas; transporte trocado
  por um roteador, URL desconhecida falha).
- `node test/freewebnovel.test.js --live` — + busca, obra (493 caps), capítulo 1 e lançamentos
  (~7 requests via curl).

## 7. Verificação ao vivo (20/12/2026)

Rotas completas do crawler numa porta separada (cache em memória, produção intocada): busca 2
resultados; obra 493 capítulos (site 493), 0 colisões de (volume,index), 0 sem nome; capa 200
image/jpeg; capítulos 1, 66, 247 e 493 com 106/197/157/1193 parágrafos e 0 suspeitos; lançamentos 20;
capítulo inexistente → 404 claro.

## 8. Riscos conhecidos

- Se o Cloudflare passar a desafiar o curl também, o provider para com "desafio do Cloudflare"
  (precisaria de navegador; não tentamos contornar).
- Layout: `#article`, `.li-row`, `.m-imgtxt .item` e o JSON do `?ajax` são os pontos de quebra;
  lista vazia de lançamentos ou capítulo vazio viram erro claro (nunca devolvem vazio).
