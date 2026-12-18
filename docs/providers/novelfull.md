# Providers `novelfull` (novelfull.com) e `novelfullnet` (novelfull.net)

Estudo feito em 2026-12-18 com ~270 requisições sequenciais (≥ 1,5–2 s entre elas na fase de
estudo; amostras brutas em `/tmp/novelfull-study/`, fora do repo).

| Arquivo | Papel |
|---|---|
| `src/template/NovelFullClassic.js` | Template compartilhado (HTTP, índice, limpeza, tema clássico do .com) |
| `src/source/en/novelfull.js` | `name: 'novelfull'`, `https://novelfull.com` — usa o template como está |
| `src/source/en/novelfullnet.js` | `name: 'novelfullnet'`, `https://novelfull.net` — overrides do tema "fwn" |
| `test/novelfull.test.js` + `test/fixtures/novelfull/` | Testes offline (fixtures reais recortadas) e `--live` |

> Não confundir com `src/template/novelFull.js`: apesar do nome, é o tema do NovelBin (puppeteer,
> `.list-novel`, `#chr-content`), usado por `src/source/en/novelbin.js`. Não foi tocado.

## 1. Acesso: robots.txt, Cloudflare, cabeçalhos

**robots.txt**

- `novelfull.com`: só `Disallow: /admin/` e `/ajax/send-mail`. Sem `Crawl-delay`.
- `novelfull.net`: `Disallow: /admin/ /account /login /register /history /search /ajax-`. Sem
  `Crawl-delay`. Anuncia `Sitemap: https://novelfull.net/sitemap.xml` ("published novels only").
  **Consequência:** no .net não usamos `/search` nem nenhum `/ajax-*` (inclui `/ajax-chapter-list`
  e `/ajax-chapter-option`, que existem no tema). Lista de capítulos = paginação; busca = sitemap.

**Cloudflare (achado importante)** — os dois domínios estão atrás do Cloudflare com *bot management*:

- `curl` do sistema (HTTP/2 ou HTTP/1.1) com UA de Chrome → 200 normalmente.
- **Qualquer cliente TLS do Node** (axios, `http2` nativo, e axios com `https.Agent` de cifras/ALPN
  ajustados) → `403` com `cf-mitigated: challenge` e página "Just a moment..." (desafio gerenciado).
  É impressão digital do TLS do Node, não volume: o curl seguiu passando no mesmo minuto.
- Imagens (`/uploads/...`) **não** são desafiadas: axios baixa normal (a rota `/api/image` funciona).

Por isso o template usa **curl via `child_process.execFile`** como transporte padrão
(`this.transport = 'curl'`): continua sendo HTTP puro (sem navegador/puppeteer), argumentos em array
(sem shell) e a URL é sempre `https://<host do provider>/...` normalizada. Sem `curl` no sistema ele
cai para axios e o desafio vira o erro claro
`Bloqueado pelo Cloudflare (desafio anti-bot) em "<url>" via axios — o site exige navegador para este cliente`.
**Requisito de deploy: `curl` instalado na máquina do crawler** (com suporte a `--compressed`).

Cabeçalhos enviados: `User-Agent` de Chrome 131 desktop, `Accept` de navegador, `Accept-Language: en-US`,
`Referer: <baseUrl>/` (no AJAX do .com: `Referer` = página da obra e `X-Requested-With: XMLHttpRequest`).

**Politeness no provider** (`RequestLimiter`, um por provider, compartilhado por todas as rotas):
no máximo **2 requisições simultâneas** e **≥ 400 ms entre inícios** (≈ 2,5 req/s no pico). Timeout de
20 s por requisição. Retry só em erro de rede/5xx (2 novas tentativas, backoff 1 s e 2 s) e em 429
(até 3 novas tentativas respeitando `Retry-After`, teto 60 s; sem o cabeçalho, 5 s × tentativa).
403/404/desafio não são repetidos.

## 2. Rotas do crawler → URLs do site e custo

| Rota | novelfull.com | novelfull.net |
|---|---|---|
| `/api/search?q=…` | `/search?keyword=<q>` (20/página), páginas 1..3 enquanto houver próxima → **1–3 req** | Catálogo do sitemap: `/sitemap.xml` + 10 sitemaps filhos (`-static` + `-1..9`, ~8.300 obras), cache em memória de 6 h → **11 req na 1ª busca, 0 depois** |
| `/api/search?q=` (vazio) | `/latest-release-novel` página 1 (o `/search?keyword=` vazio devolve 0) → **1 req** | `/latest-release-novel` página 1 → **1 req** |
| `/api/chapters?url=…` | Página da obra + `/ajax-chapter-option?novelId=<id>` (lista inteira) → **2 req para qualquer tamanho** (fallback: paginação, 50/página) | Página da obra + `?page=2..N` (40/página) → **⌈capítulos/40⌉ req** |
| `/api/chapter-content?url=…` | Página do capítulo → **1 req** | Página do capítulo → **1 req** |
| `/api/latest` | `/latest-release-novel` (20 itens) → **1 req** | `/latest-release-novel` (22 itens) → **1 req** |
| `/api/image` | genérica (axios + Referer = baseUrl) — funciona, imagens não são desafiadas | idem |

**Obra de 2000 capítulos:** .com = 2 requisições (~1–2 s; Martial Peak, 6139 capítulos, levou 1,6 s);
.net = 50 requisições (~20 s com o limitador; medido: Release that Witch, 1501 capítulos/38 páginas,
15,6 s; Coiling Dragon 808/21 páginas, 9 s). Obras gigantes no .net (ex.: 7635 capítulos = 191 páginas)
ficam perto de 80 s — dentro do timeout de 180 s do provider-sync, mas é o ponto mais lento.

Sem `type`, a rota acha o provider por `url.startsWith(baseUrl)`: URLs com `www.`/`http:` só funcionam
passando `type=novelfull`/`type=novelfullnet` (o provider normaliza qualquer variação depois disso).

## 3. Diferenças entre os domínios

| | novelfull.com | novelfull.net |
|---|---|---|
| Tema | Clássico (Bootstrap): `.list-truyen .row`, `.info-holder`, `#list-chapter ul.list-chapter`, `#chapter-content` | Fork "fwn": `.li-row .li`, `.m-info/.m-imgtxt`, `#list-chapter[data-*] #idData`, `.m-read #chapter-content` |
| Catálogo | Próprio, ids pequenos (Rebirth… = 1754) | Mesmo banco de origem nas obras antigas (Renegade Immortal = 149, Release that Witch = 107, Coiling Dragon = 65 nos dois), catálogo novo diferente (Magical Emperor = 7159) |
| Lista de capítulos | 50/página + AJAX completo | 40/página (`data-page-size`), `per-page` ignorado; AJAX proibido no robots |
| Total de capítulos | não aparece (só a última página) | `data-total-chapters`, `data-total-page` no `#list-chapter` |
| Livros/volumes | não informa (Coiling Dragon reinicia "Chapter 1" sem dizer o livro) | Títulos `Book N - Chapter M – …` quando o capítulo tem livro |
| Título no capítulo | `a.chapter-title[title]` | `.chapter-heading-text` (h1.chapter) |
| Capa | `/uploads/webp/novel/<slug>[-hash].webp`, 350×466, mesma na listagem e na obra (`meta[name=image]`) | `/uploads/thumbs/<slug>-<hash>-<hash>.jpg`: `og:image` 221×324 (**maior**), img da obra 207×270, listagem 100×136 |
| Nomes alternativos / Source | `Alternative names:` e `Source:` (tradutor) | não existem na página |
| Status | `Status: Ongoing/Completed` | `OnGoing/Completed` (ícone `glyphicon-time`) |
| Rating | `#rateVal` (0–10) | `.vote-summary` "4.3 / 5" |
| URLs de capítulo | podem diferir do .net para o MESMO capítulo: RTW 1501 = `/release-that-witch/chapter-1501.html` no .com e `/release-that-witch/chapter-1501-1501-release-that-witch-side-story-part-3.html` no .net |
| Lixo no capítulo | iframe a-ads no topo e fim, caixa "If you find any errors…", h3/h4 com título | slot `.fwn-slot-host` (pubadx) no meio, `<style>.bg-ssp-…` herdado, gancho CSS `p:nth-last-child(N)` |
| Encoding | UTF-8 | UTF-8 |

Não misture os dois providers na mesma obra: a numeração pode diferir (ex.: Coiling Dragon é
`posição` no .com e `Book N / Chapter M` no .net).

## 4. Seletores

**.com** (template)
- Listagem/busca/latest: `.list-truyen .row` → `h3.truyen-title a` (url, título), `img.cover[src]`,
  `span.author`, `.text-info a .chapter-text` (último capítulo), `.label-full` = completo.
  Paginação: maior `page=N` em `ul.pagination a[href]`.
- Obra: título `.col-info-desc h3.title`; capa `.info-holder .book img` (fallback `meta[name=image]`);
  `.info > div` com `h3` "Author:/Alternative names:/Genre:/Source:/Status:" (links ou texto separado
  por vírgula, "N/A" ignorado); sinopse `.desc-text` (parágrafos → texto com `\n\n`);
  id `#rating[data-novel-id]`; última página `ul.pagination`.
- Lista: `#list-chapter ul.list-chapter li a` (`title`, `href`) e `/ajax-chapter-option?novelId=<id>`
  → `<select><option value="/slug/chapter-x.html">Título</option>…`.
- Capítulo: `#chapter-content`; título `a.chapter-title`; prev/next `#prev_chap/#next_chap`
  (não usados); "Report chapter"/"Tip: … keyboard keys" ficam **fora** do conteúdo.

**.net** (overrides em `novelfullnet.js`)
- Listagem: `.li-row .li` → `h3.tit a`, `.pic img`, `a.chapter[href]` (último capítulo; o texto é só
  "621 Chapters", então o rótulo sai da URL: `Chapter 632`), selo `Full` (`.s2/.s3`).
  Paginação: `nav.pages a[href]` (`?page=N&per-page=22`).
- Obra: título `.m-desc h1.tit`; capa `meta[property=og:image]`; `.m-imgtxt .txt .item` por ícone
  (`glyphicon-user` autores, `-th-list` gêneros, `-time` status, `-globe` idioma); sinopse
  `#novel-summary-inner`; `#list-chapter` com `data-novel-id`, `data-total-page`, `data-total-chapters`.
- Lista: `#idData li a` (`title`, `href`) nas páginas `?page=N`. Os "6 Latest Chapters"
  (`#latest-chapter`, ordem decrescente) não entram na lista.
- Capítulo: `#chapter-content` dentro de `.m-read .txt`; título `.chapter-heading-text`.

## 5. Lista de capítulos: AJAX × paginação (verificado)

- .com `ajax-chapter-option`: devolve a lista inteira na ordem de leitura. Comparado com a paginação
  completa: **The Rebirth of the Fierce Little Cute Girl 644 = 644** (13 páginas) e **Tensei Shitara
  Slime (WN) 417 = 417** (9 páginas), mesmas URLs e títulos na mesma ordem. Nenhuma divergência vista.
  Ainda assim o provider só aceita o AJAX se (a) os itens da página 1 forem o prefixo exato da lista
  e (b) a contagem couber na paginação (`(últimaPágina-1)*50 < n ≤ últimaPágina*50`); senão cai
  para a paginação e registra o motivo em `notes`.
- .net paginação: contagem final conferida com `data-total-chapters` — bateu em Magical Emperor
  (621), Coiling Dragon (808), Release that Witch (1501), A Date With Faet (188), Mo Qiu's Immortal
  Fate (78). Divergência vira aviso em `notes` (não erro: pode ser capítulo novo no meio do crawl).
  Páginas buscadas em paralelo (limitador), desduplicadas por URL; erro em qualquer página derruba a
  rota (melhor falhar do que devolver lista furada).

`readNovelInfo` devolve, além do contrato (`title, coverUrl, author, titles, genres, synopsis,
status, chapters, volumes, data`), os extras `novelId, source, rating, indexMode, chapterListMethod,
notes`, e cada capítulo leva `indexSource` (`titulo` | `interpolado` | `posicao`).

## 6. Estratégia de índice

O pipeline chaveia por `(volume, index)`; `capitulo` é sempre exatamente `Chapter <index>`
(nunca o título — o rótulo inglês passa direto pelo `resolveChapterIndex`); `name` é o título sem
`Book N -`, sem `Chapter N -/:` e sem o 2º número que o .com cola ("Chapter 644 - 643: X" → "X").

**Regra** (por grupo = obra inteira, ou cada livro quando há volumes):

1. Número do título: `^Chapter N` (aceita `Chapter - 1344`, `Chapter 250.1Huo`, `Chapter 1498(END)`,
   ZWSP antes) ou número solto com separador (`1. Challenged`, `12 - X`). **Nunca o número da URL**
   (`chapter-9751-…` é o 975.1; `chapter-2760.html` é o 2756º item).
2. Âncoras = maior subsequência **estritamente crescente** desses números, com desempate
   determinístico (em cada passo, o elemento mais antigo). Repetido → o primeiro fica com o número.
3. Modo `titulo` se ≥ 50 % dos itens têm número **e** ≥ 80 % dos numerados são âncoras. Âncora usa o
   próprio número (inclusive decimais do site: 975.1, 1.1..1.4).
4. Itens sem número/fora de sequência recebem valores entre as âncoras vizinhas com **passo fixo
   0,01** (0,001… só se não couber: 975 → 975.01 antes de 975.1). Antes da 1ª âncora: a partir de
   `floor(1ª) - 1` (Prologue → 0.01). Depois da última: sem teto (149.01, 149.02, …).
5. Senão, modo `posicao`: índice = posição 1..N na lista do site.
6. Volumes só quando o site os informa (`Book N -` em ≥ 90 % dos títulos, livros em ordem não
   decrescente; sem prefixo herda o anterior) — hoje só no .net. Sem isso, `volume: null`.
7. Trava final: se algum grupo não sair estritamente crescente, vira `posicao` (não acontece nos
   casos conhecidos; é rede de segurança contra chave repetida).

**Por que é estável:** o índice de uma âncora é o número que o site imprime, não a posição; capítulo
novo no fim não altera âncoras antigas (desempate pelo mais antigo) e o passo 0,01 não depende do
tamanho da sequência, então item sem número no fim mantém o valor quando o próximo "Chapter N"
chega (testado). Side story inserida entre 2 e 3 vira 2.01 sem mexer em nada.

**Anomalias reais encontradas** (índice resultante entre colchetes):

| Obra / URL | Anomalia | Resultado |
|---|---|---|
| .com `/the-rebirth-of-the-fierce-little-cute-girl/chapter-644-643-completely-different.html` | "Chapter 644 - 643": 1º número = sequência do site (= posição), 2º = número original | [644], name "Completely Different" |
| .com `/when-she-stops-being-dramatic/chapter-672-217-…`, `chapter-669-216-…`, `chapter-670-216-…` | 2º número repete (216, 216), o 1º não | [669], [670], [672] |
| .com `/renegade-immortal/chapter-717-escaping-alive-1.html` e `chapter-717-thunder-prison2.html` | número repetido (partes) | [717], [717.01] |
| .com `/renegade-immortal/chapter-9751-heaven-defying-bead-opens-once-more-1.html` | "Chapter 975.1", URL diz 9751 | [975.1] |
| .com `/renegade-immortal/chapter-1740-2-double-elements-armor-2.html` | "Chapter 1740 (2)" | [1740.01], name "Double Elements Armor (2)" |
| .com/.net `/renegade-immortal/postscript.html` | sem número, último (2093 itens, último número 2088) | [2088.01] |
| .com `/the-good-for-nothing-seventh-young-lady/chapter-1906-kehrs-invitation-6.html` antes de `…-5.html` | ordem trocada + número repetido; 1905 não existe | (6)=[1906], (5)=[1906.01] (ordem do site mantida) |
| .com `/the-good-for-nothing-seventh-young-lady/chapter-2760.html` | lista tem 2756 itens; faltam 1905, 1919, 2225, 2342, 2352… ; títulos com `\u200b` (2131, 2132); "Chapter 2134 - Chapter 2134" | [2760] |
| .com `/tensei-shitara-slime-datta-ken-wn/prologue.html`, `intermission-*.html` | Prologue + 4 Intermissions sem número; "Chapter 01" | [0.01], [18.01], [143.01], [161.01], [185.01] |
| .com `/unrivaled-tang-sect/chapter-11-…` … `chapter-6224-conclusion.html` | partes "Chapter 1.1".."622.4", Prologue, "80.2" repetido, "Chapter 250.1Huo…" sem separador | [1.1]…[622.4], [0.01], [80.21] |
| .com `/martial-peak/chapter-1344-ice-road.html` | "Chapter - 1344, Ice Road" | [1344] |
| .com Martial Peak, 2º "Chapter 451 – Who Benefited The Most" (seria 452) | número digitado errado | [451.01] |
| .com `/release-that-witch/chapter-1499.html` … `chapter-1501.html` | side stories só com "Chapter 1501"; corpo começa "1501 Release That Witch: Side Story (Part 3)"; "Chapter 1498(END)" | [1499]…[1501] |
| .com `/coiling-dragon/chapter-1-magical-beast-shadowmouse.html` (24º item) | "Chapter 1" reinicia a cada livro (806/808 numerados, só 64 em sequência) | modo `posicao` [1..808] |
| .net mesma obra: `Book 2 - Chapter 1 – Magical Beast, Shadowmouse`; `/coiling-dragon/rwxs-afterword.html` = "Book 21 - RWX's Afterword" | livros explícitos | volume 2 [1]; volume 21 [44.01], [44.02] (21 volumes) |
| .net `/the-magical-emperor-from-hogwarts/chapter-632-…` | 621 capítulos, números até 632 (falta 615 etc.) | [632] (não 621) |
| .net `/a-date-with-faet/1-challenged.html` … `the-aftermath-part-5.html` | títulos "1. Challenged"; depois do 149 vêm 39 sem número ("150a Elated", "Epilogue", "Extras #1", "The Aftermath – Part N") | [1..149], [149.01..149.38], "Interlude" [20.01] |
| .net `/cant-opt-out/arc-f111-chapter-7-…` | "Arc F1.11 \| Chapter 7: …" (não começa com Chapter) | provável `posicao` (não baixado inteiro) |
| .com `/the-soldier-king-becomes-a-useless-little-girl/chapter-1796-1788.html` | só números | name = título inteiro "Chapter 1796 - 1788" |

## 7. Limpeza do corpo (`downloadChapterBody`)

Saída: só `<p>texto</p>` (texto escapado; imagem vira `<p><img src="abs"></p>`), depois
`processImagesInContent` se `image`, e o mesmo pós-processamento do mvlempyr
(`.replace(/"/g, "'").replace(/\n/g, '')` — aspas duplas do diálogo viram simples, como no mvlempyr).
Erros em português: `Conteúdo do capítulo não encontrado em "<url>" (sem #chapter-content)` e
`Capítulo vazio depois da limpeza em "<url>"`.

**Ordem:**
1. Parágrafos escondidos por regra CSS da própria página (`display:none`, `left:-9999px`,
   `font-size:0`…) que mire `p/div/span` — o .net tem `.m-read .txt p:nth-last-child(0){position:absolute;left:-9999px}`
   em todo capítulo (hoje N=0, não casa nada; se virar N>0 é marca d'água invisível). Regra que pegaria
   > 20 % dos parágrafos é ignorada (segurança).
2. Remoção estrutural: `script, style, iframe, ins, noscript, form, button, select…`, `[data-aa]`
   (a-ads do .com), `.fwn-slot-host/.pubadx-slot/[data-ad-slot]` (.net), `[class^=bg-ssp]`, `.ads`,
   `.chapter-nav`, `.box-notice`, `#chapter_error`, elementos `display:none/hidden/aria-hidden`.
3. Achatamento em blocos: `p/div/hN/li/br…` fecham bloco; inline (`strong, em, i, span, a`) não.
   Funciona com `<p>` e com texto solto + `<br>`. Remove `\u200b-\u200d \u2060 \ufeff \u00ad`, `&nbsp;`,
   tags vazadas como texto (`&lt;i&gt;…&lt;/i&gt;` no TBATE 172) e blocos vazios.
4. Linhas de lixo (regex de linha inteira, ver `JUNK_LINE_PATTERNS`):
   - **visto** .com, 100 % dos capítulos: `If you find any errors ( Ads popup, ads redirect, broken links, non-standard content, etc.. ), Please let us know < report chapter > so we can fix it as soon as possible.`
   - **visto** .net (`/the-beginning-after-the-end/chapter-172.html`): `*** You are reading on https://ReadReadNovelFullonline.com ***`
   - **visto** .net DMWG (`/dragon-marked-war-god/chapter-1181-life-and-death-stage.html`): `This is 6/8 chapter!`,
     `Be sure to support us in Patreon if you are able to!`, `[Please support us in DMWG Patreon (DMWG Patreon) if you are able to! So that we can release at a faster rate!]`,
     `This translation originated from Liberspark.`, `If a mistake or mistakes were found in this chapter, feel free to comment below.`,
     `Certain name of skills will not be capitalized but italicized.`, `Some terms are subject to change when better suggestions are selected.`
     (+ o `Note:` que sobra órfão no fim depois disso).
   - **defensivo** (padrões típicos desse tipo de site, não vistos nesta amostra): `Find authorized novels in Webnovel…`,
     `This chapter is updated by …`, `Tip: You can use left, right, A and D keyboard keys…` (no .com fica fora do conteúdo),
     `Read latest chapters at <domínio>`.
   - Marca de agregador ofuscada em linha curta (≤ 220 chars): `novelfull, novelbin, lightnovelpub,
     lightnovelworld, freewebnovel, novelfire, readlightnovel, boxnovel, mtlnovel, novelnext` com
     `0/3/ο/ε` no lugar de o/e e pontuação entre as letras (`n0vel.full`, `nov(e)lfull`,
     `ReadReadNovelFullonline`), **nunca com espaço** — "a novel full of surprises" passa.
   - Linha curta com `patreon` + (support/donate/release/chapters/tier/advance).
5. Créditos só nos 4 primeiros blocos, com rótulo e dois-pontos ou "by": `Translator: Yunyi Editor: Yunyi`,
   `Translator: Atlas Studios Editor: Atlas Studios` (no .com vem como `<strong>Translator: </strong>Atlas Studios <i></i> <strong>Editor: </strong>…` num `<p>`),
   `Translator: EndlessFantasy Translation Editor: EndlessFantasy Translation`, `Translator: StarveCleric Editor: StarveCleric`,
   `Translator: Nyoi-Bo Studio Editor: Nyoi-Bo Studio`, `Edited by Aelryinth`. "Editor Wang nodded" não casa.
6. **Título repetido como 1º bloco** (só um bloco, só entre os 2 primeiros, ≤ 200 chars) é removido quando:
   - igual (sem pontuação/caixa) ao título da página ou ao nome sem "Chapter N" — e, no caso do nome,
     não termina como frase a menos que o nome também termine assim ("Silence." num capítulo "Silence" fica);
   - começa com `Chapter/Book/Vol` e tem o MESMO número do capítulo: `Chapter 644: Chapter 643: Completely Different` (h4 do .com),
     `Chapter 1681: Chapter 1681: You're the Thick-Skinned One` (.net), `Book 2, Growing Up, Chapter 1 – Magical Beast, Shadowmouse`,
     `Chapter 1950, Ice Cliff`, `Chapter 172: Inside The Tavern II` (página diz só "Chapter 172");
   - número solto igual ao do capítulo, ≤ 120 chars e sem cara de frase: `1501 Release That Witch: Side Story (Part 3)`
     ("3 days later, he woke up." no capítulo 3 fica);
   - começa com Chapter/Book e termina com o nome.
   Exemplos que ficam: `=::= Tegan's PoV =::=`, a última linha igual ao título (Magical Emperor 632).

**Decisões (mudáveis):** notas do autor (`A/N: …`, `Thanks for reading...`) e notas de editor
(`[Editor's note: a weir is a barrier…]`) **ficam** — são do texto original, não do site. Créditos de
tradutor e promoções do tradutor **saem**.

Contagem de parágrafos (paridade 1:1): nos 46 capítulos amostrados (.com e .net), `<p>` com texto do original −
removidos = parágrafos de saída, exceto o h3/h4 de título do .com (que não é `<p>`).
Capítulos conferidos ao vivo: .com Renegade Immortal Postscript (66 p), LOTM 467 (84), When She Stops
672 (39), Release that Witch 1501 (174); .net TBATE 172 (81), DMWG 1181 (45, medido antes da regra do `Note:` órfão — a remoção está coberta pela fixture),
Coiling Dragon RWX's Afterword (12), Magical Emperor 1 (160).

## 8. Busca no .net via sitemap

`/sitemap.xml` (índice) → `sitemap-reviewed-static.xml` + `sitemap-reviewed-1..9.xml`, só `<loc>`
(sem título/capa). Ficam só URLs `/<slug>.html` do próprio host (8.284 obras em 2026-12-18). Busca:
todos os termos da consulta (minúsculo, sem apóstrofo) precisam estar no slug sem hífens; ordem:
slug igual à frase, começa com a frase, termos como palavras inteiras, resto; até 60 resultados.
Título vem do slug (`lets-squander-a-billion-first` → "Lets Squander A Billion First"),
`imageUrl: null`, `chapter: null`, extra `titleFromSlug: true`. Para ligar a busca HTML do site
(proibida no robots), `useSiteSearch = true` no construtor do .net — **não testado** de propósito.

## 9. Listas do site (documentadas, só latest é usada)

`/latest-release-novel` (.com 20/página, 92 páginas; .net 22/página, 377 páginas), `/hot-novel`,
`/most-popular`, `/completed-novel`, `/genre/<Nome>` (com `+` no lugar de espaço), `/author/<Nome>`,
`/status/Ongoing` (.com). Mesmo HTML de listagem de cada tema (seletores da seção 4).

## 10. Testes

```
cd mahou-crawler
node test/novelfull.test.js          # offline (fixtures), ~3 s
node test/novelfull.test.js --live   # + ~7 req no .com (Tensei) e ~15 no .net (Mo Qiu's Immortal Fate + sitemap)
```

## 11. Riscos conhecidos

- **Cloudflare/TLS:** depende do `curl` do sistema passar no bot management. Se o Cloudflare passar
  a desafiar o curl também, só navegador resolve (puppeteer já é dependência do repo, como no novelbin).
- **Robots do .net:** paginação custa ⌈N/40⌉ requisições; obras > 5000 capítulos passam de 60 s.
- **Troca de modo:** o modo (título/posição) é decidido a cada crawl. Uma obra perto do limite
  (ex.: muitos itens sem número sendo publicados no fim, como A Date With Faet com 39/188) pode virar
  `posicao` se os sem-número passarem de 50 %, e aí todos os índices mudam. `notes`/`indexMode`
  mostram o modo; vale o provider-sync alertar quando o modo de uma obra mudar.
- **Correções do site:** se o site renumerar/consertar um título (ex.: o "451" duplicado do Martial
  Peak virar 452), o índice daquele capítulo muda (451.01 → 452) — inevitável usando o título.
- **Modo posição** (Coiling Dragon no .com, obras sem "Chapter N"): estável para capítulos novos no
  fim, mas uma inserção no meio desloca todo o resto.
- **Mais de 99 itens sem número seguidos** no fim da lista: estável (sem teto); entre duas âncoras,
  o passo cai para 0,001 e os valores daquela faixa mudam.
- "Chapter 0" como 1ª âncora faz o Prologue anterior ficar negativo (-0.99). Não visto.
- O nome tira um número repetido no começo ("Chapter 12 - 12 Monkeys" → "Monkeys"). Raro.
- `title` vindo do slug na busca do .net não tem pontuação ("Lets", sem "!"/"?").
