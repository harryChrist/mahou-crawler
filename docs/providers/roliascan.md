# RoliaScan (roliascan.com) — estudo e decisões do provider

Provider: `src/source/en/roliascan.js` (`name: 'roliascan'`, `baseUrl: https://roliascan.com`).
Testes: `test/roliascan.test.js` + `test/fixtures/roliascan/`.
Estudo feito em 18/12/2026, com requests sequenciais (≥ 1,5–2 s entre eles), UA de Chrome desktop,
~270 requests de pesquisa + ~40 de verificação. Nenhum 403, 429 ou desafio do Cloudflare.

O site mistura manga, manhwa, manhua e novel (no dia: 1546 manga, 1689 manhwa, 422 manhua,
**187 novels**). O provider é **estritamente novel**.

## 1. Plataforma

- WordPress (cabeçalho `x-powered-by: WordOps`, nginx, Redis Object Cache, cache de página do
  Nginx-Helper) com tema próprio **`mangapeak`** (o JS se chama "MangaTaro"); conteúdo em
  `/content/` (não `/wp-content/`).
- Cloudflare na frente (`server: cloudflare`, `cf-cache-status: DYNAMIC`). Com HTTP simples
  (axios) + UA de desktop não há desafio — puppeteer **não** é necessário.
- Não é Next/Nuxt: nada de `__NEXT_DATA__`. O HTML das páginas de obra e de capítulo é renderizado no
  servidor; a lista de obras do `/browse/` e a lista de capítulos vêm por JSON (AJAX).
- O texto dos capítulos parece importado de outro site feito em React (sobram `<!-- -->` no meio
  dos parágrafos) — o tema só imprime.
- Endpoints JSON públicos encontrados nos scripts do tema:

| Endpoint | Método | Usado? | Observação |
|---|---|---|---|
| `/wp-json/manga/v1/load` | POST JSON | **sim** (busca/listagem) | o que o `/browse/` usa; filtro de tipo no servidor; 24 por página |
| `/auth/manga-chapters?manga_id&offset&limit&order` | GET | **sim** (capítulos) | máx. 500 por página; comentário no `manga.js`: "abuse is limited per IP by nginx" |
| `/wp-json/manga/v1/latest-chapters?page=` | POST | não | últimos capítulos de **todos** os tipos (18 por página, pouquíssima novel) |
| `/auth/search` | POST `{query, limit}` | não | busca do cabeçalho; mistura tipos, máx. 20 |
| `/auth/chapter-content?chapter_id=` | GET | **não** | só capítulos de imagem; tem checagem de papel (403 `INSUFFICIENT_ROLE`) |
| `/wp-json/` (raiz), `/wp-json/manga/v1/search`, `popular`, `highscore` | — | não | não precisamos |

- `sitemap.xml` do robots aponta para **outro domínio** (`roliascans.org`) — não usado.

## 2. robots.txt e limites

- `User-agent: *` → `Allow: /`, **sem `Crawl-delay`**. Proíbe `/*?s=`, `/search/`, `/author/`,
  `/feed/`, `/wp-admin/` (menos `admin-ajax.php`), `/xmlrpc.php` e **`/content/media/`,
  `/content/uploads/`** ("Media / static assets — no need to crawl, free up budget").
- Os caminhos que o provider chama (`/wp-json/manga/v1/load`, `/auth/manga-chapters`, `/manga/…`,
  `/read/…`, `/home/`) **não** estão proibidos. A busca não usa `?s=` nem `/search/`.
- As **capas** ficam em `/content/media/…` (proibido no robots, pensado pra orçamento de crawler de
  buscador). O provider só devolve a URL; quem baixa é o `/api/image` sob demanda (1 imagem por obra).
  → decisão do dono (ver §12).
- Educação no provider: intervalo mínimo de **350 ms entre o início de requests** (vale para a
  instância inteira), **concorrência 2** nas páginas da lista de capítulos, timeout de **20 s**,
  nova tentativa com backoff (1 s, 2 s, 4 s) só em 5xx/erro de rede, **429** respeita `Retry-After`
  (ou 5 s × tentativa, teto 60 s, até 4 tentativas), **403 / desafio do Cloudflare para na hora**
  com erro claro (não insiste), 404 vira erro "página não encontrada".

## 3. Rotas do crawler → chamadas ao site (custo)

| Rota do crawler | Método do provider | Chamadas ao site | Custo típico |
|---|---|---|---|
| `GET /api/search?type=roliascan&q=` | `searchNovel(q)` | `POST /wp-json/manga/v1/load` com `types:'["Novel"]'`, `search:q`, página 1, 2, … até vir < 24 | `q` vazio: **8** requests (187 novels hoje); termo real: **1** (raramente 2) |
| `GET /api/chapters?type=roliascan&url=` | `readNovelInfo(url)` | `GET /manga/<slug>/` (HTML) + `GET /auth/manga-chapters` × ⌈total/500⌉ (concorrência 2) | 1 + ⌈total/500⌉: Martial Way (65) = **2**; Mother of Learning (111) = **2**; Shadow Slave (3241) = **8**; The Mech Touch (6883) = **15**. Manhwa: **1** (rejeita antes da API) |
| `GET /api/chapter-content?type=roliascan&url=&image=` | `downloadChapterBody(url, image)` | `GET /read/<slug>/ch<N>-<id>/` (HTML) | **1** (capítulos de novel não têm `<img>`) |
| `GET /api/latest?type=roliascan` | `getLatestReleases()` | `GET /home/` (HTML, ~350 KB) | **1** |
| `GET /api/image?url=` | genérico (Referer = baseUrl) | a URL da capa | 1 por imagem |

Sem `type`, a rota acha o provider por `url.startsWith('https://roliascan.com')` — URL com `www.`
ou `http://` só funciona passando `type=roliascan` (o provider normaliza, a rota não).

## 4. Seletores e campos

### Listagem/busca — `POST /wp-json/manga/v1/load`
Corpo (strings JSON dentro do JSON, igual ao `mangalist.js` do site):
`{"page":1,"search":"","years":"[]","genres":"[]","types":"[\"Novel\"]","statuses":"[]","sort":"post_desc","genreMatchMode":"any"}`.
Resposta: array de `{id, title, url, cover, score, votes, status, year, type, description}`;
página vazia (`[]`) no fim. Outros filtros do `/browse/`: `statuses` (`Ongoing`, `Completed`,
`Hiatus`, `Cancelled`), `genres`, `years`, `sort` (`post_desc|post_asc|title_asc|title_desc|popular_desc|release_desc|release_asc`).
A busca casa **título, nomes alternativos e sinopse** ("Learning Martial Arts", nome alternativo, acha
The Martial Way). Mapeamento: `url` → `/manga/<slug>/` normalizado, `title` sem o sufixo
` (Novel)`, `imageUrl` = `cover`, `status` = `status`, `chapter` = **null** (o endpoint não traz o
último capítulo; buscar a lista de cada obra só pra isso custaria 1+ request por resultado).

### Página da obra — `/manga/<slug>/`
- `body[data-manga-id]` (também `.chapter-list[data-manga-id]`) → id usado na API de capítulos.
- JSON-LD `{"@type":"Book","genre":"Novel","status":"Ongoing","author":{"name":…},"image":…,"numberOfEpisodes":65}`
  (manhwa: `"@type":"ComicSeries","genre":"Manhwa"`).
- `h1` (primeiro) = título; `<p>` imediatamente depois do `h1` = nomes alternativos separados por
  ` / ` (às vezes ` | `); spans do bloco do título = badges de tipo/status/ano; `a[href*="/tag/"]` no
  mesmo bloco = gêneros; `#description-content-tab p` = sinopse (parágrafos unidos com `\n\n`).
- Capa: `image` do JSON-LD / `og:image` (`/content/media/manga-<id>-cover-<timestamp>.<ext>`, já é o
  arquivo original — a listagem usa a mesma URL; sufixo `-LxA` de miniatura, se aparecer, é removido).
- `<title>`: `"<Nome> Novel | Read Online Free at roliascan.com"` (manhwa: `"<Nome> Manhwa | …"`).
- Autor: string única (várias pessoas separadas por vírgula) → array (`split` em `,` `;` `&`).
- `status` = texto do site em inglês (`Ongoing`, `Completed`, `Hiatus`, `Cancelled`), como no `novelfullnet`.

### Lista de capítulos — `GET /auth/manga-chapters?manga_id=<id>&offset=<n>&limit=500&order=ASC`
Resposta `{success, chapters:[…], total, offset, limit, has_more}`; item:
`{id, chapter:"1", title, date:"2 weeks ago", chapter_type:"text", group_id, language:"en", group_name, group_avatar, likes, url}`.
`limit` acima de 500 é ignorado (pedido de 5000 voltou 500). Ordem `ASC` = número do capítulo.
Nas 187 novels (65.175 itens das primeiras páginas): todos `chapter_type: "text"`, `language: "en"`,
número inteiro (nenhum decimal), nenhum número repetido, URL sempre `/read/<slug>/ch<N>-<id>/`
(decimal do site vira `ch197-1-<id>` em manhua: `Mr. Zombie` 197.1). **Não existe campo de bloqueio.**

### Capítulo — `/read/<slug>/ch<N>-<id>/`
- Texto: `.reader-text` (filhos diretos `<p>`; inline `<em>`, `<i>`, `<strong>`, `<sup>`).
- Anúncio fica **fora** do texto (`.rolia-ad-slot[data-ad-zone]` irmão anterior), assim como
  navegação, doação PayPal, "Report Broken Chapter", comentários e breadcrumbs.
- `<title>`: `Chapter <N> - <Obra> | Read Novel Online at roliascan.com` (quadrinho: `Read Manhwa Online`).
  JSON-LD `Chapter` (quadrinho: `ComicIssue`). `body[data-chapter-number]`.
- Capítulo de quadrinho: sem `.reader-text`; tem `#reader-media[data-manga-type="Manhwa"]`
  + `#chapter-images-container` (imagens carregadas por JS via `/auth/chapter-content`) e o bloco
  oculto `#access-denied-container` ("Access Restricted — This content is not available anymore").
- A página **não traz o título do capítulo** (só "Chapter N"); o título só existe na lista.
- O select `#chapter-select` repete a lista inteira (por isso páginas de 150 KB a 1,5 MB).

### Lançamentos — `/home/`
Bloco "Recently Added Novels / Latest novel chapters from our library": `#novels-slider-container`,
15 cards (`a[href*="/manga/"]` com `title`, `img`, `a[href*="/read/"]` "Ch. 252"), ordenados pelo
capítulo mais recente. É montado pelo servidor só com obras do tipo Novel. O resto da home (e o
`latest-chapters`) é de todos os tipos — **não usamos**.

## 5. Filtro novel-only (regras)

1. **Busca/listagem**: o servidor filtra (`types:'["Novel"]'`) **e** o provider descarta qualquer item
   cujo `type` não seja `Novel` (sem `type` = fora).
2. **readNovelInfo**: antes de chamar a API de capítulos, lê três marcadores na página da obra —
   JSON-LD (`genre`/`@type`), badge de tipo, `<title>`. Regra estrita: **todos** os marcadores
   presentes têm que dizer Novel e pelo menos um tem que existir; senão
   `Error("RoliaScan: esta obra não é novel (tipo: manhwa)")` (ou `desconhecido`). Custa 1 request.
3. **downloadChapterBody**: `<title>` "Read X Online" ou `#reader-media[data-manga-type]` diferente
   de Novel → `Error("RoliaScan: capítulo não é de novel (tipo: manhwa) — <url>")`.
4. **Lista de capítulos**: item com `chapter_type` ≠ `text` fica fora (vai pra `skippedList`).
5. **latest**: só o bloco `#novels-slider-container` (conferido ao vivo: os 15 estão no catálogo de novels).
6. **O slug não decide nada.** Prova real: `https://roliascan.com/manga/omniscient-first-person-s-viewpoint-novel/`
   é **manhwa** (a novel é `…-novel-novel/`), e 9 novels não têm `-novel` no slug
   (`shadow-slave`, `lord-of-the-mysteries`, `reverend-insanity`, `mushoku-tensei`, `kill-the-sun`, …).
   Os títulos às vezes têm "(Novel)" no fim — removido do `title`.

## 6. Estratégia de index

- **`index` = número do capítulo do site** (campo `chapter` da API; reserva: o `<N>` do slug
  `ch<N>-<id>`). O número faz parte da URL do capítulo, então para a mesma URL ele **não muda**
  entre coletas: capítulo novo entra com número novo, buraco preenchido depois entra com o próprio
  número, e nada é renumerado. Não usamos posição na lista (mudaria quando um buraco fosse preenchido).
- `capitulo` = `` `Chapter ${index}` `` (sempre); `volume: null` (o site não tem volumes; numeração
  "1-42" de Lord of the Mysteries é só texto do título); um volume `Chapters` em `data`.
- Ordem: `index` crescente. **Buracos ficam buracos** (o pipeline enxerga o que falta).
- Mesmo número duas vezes (outro grupo/versão; não visto em novel, existe no modelo de grupos do
  tema): fica o de **menor id** (o mais antigo, estável quando outro grupo sobe a mesma), o outro vai
  para `skippedList` com o motivo. Idioma ≠ `en` também vai para `skippedList`.
- Decimal é aceito (`10.5` → `capitulo: "Chapter 10.5"`, `index: 10.5`); não existe hoje em novel.
- `name` = título sem o prefixo: "Chapter 260 – The Prison" → "The Prison"; "1: Nightmare Begins" →
  "Nightmare Begins"; "Ch. 1 - Rebirth" → "Rebirth"; "Chapter 80 80 – Investing" → "Investing";
  "Chapter 82: …【First Subscription Request!!!】_2" (índice 84) → "…_2". Prefixo numérico **sem**
  a palavra Chapter só sai quando o número = índice ("Episode 89: Partner (2)" no índice 274 e
  "451 Spirit Pivot_1" no 459 ficam intactos — é a numeração da obra original). Título vazio/"N/A"
  ou só "Chapter N" com N ≠ índice → `Chapter <index>`.

Exemplos reais (o número do título ≠ número do site é comum: 2.995 dos 9.506 títulos com prefixo):

| URL | `chapter` do site | título da API | index | name |
|---|---|---|---|---|
| `/read/the-regressor-and-the-blind-saint-novel/ch0-343716/` | 0 | Prologue | 0 | Prologue |
| `/read/the-regressor-and-the-blind-saint-novel/ch1-166135/` | 1 | Chapter 0 | 1 | Chapter 1 |
| `/read/kidnapped-dragons-kr-web-novel/ch274-107853/` | 274 | Episode 89: Partner (2) | 274 | Episode 89: Partner (2) |
| `/read/the-beginning-after-the-end-novel/ch377-114989/` | 377 | Chapter 374.5 | 377 | Chapter 377 |
| `/read/immortality-through-array-formations-novel/ch458-231443/` | 458 | Chapter 458 = 450 Opening the Coffin_1 | 458 | 450 Opening the Coffin_1 |
| `/read/as-a-father-i-just-want-to-quietly-watch-you-live-a-long-life-novel/ch84-171523/` | 84 | Chapter 82: …【First Subscription Request!!!】_2 | 84 | The Bull Demon of Two Divinities, Bodhi Blood Tears_2 |

### Anomalias de numeração encontradas
- **Buracos** em 88 das 177 novels com capítulos (só nas primeiras 500 posições). São capítulos que o
  site simplesmente não tem (ids de post consecutivos dos dois lados do pulo), **não** bloqueio.
  Ex.: Release That Witch 103 → 269 (`/read/release-that-witch-novel/ch103-284085/` → `ch269-284087`),
  Immortality Through Array Formations 463 → 947, Lord of the Mysteries 233 → 242,
  The Regressor and the Blind Saint 211/259/276, Mother of Learning 84.
- **Capítulo 0** em 12 novels (prólogo).
- **Prólogo duplicado** com números diferentes: Regressor and the Blind Saint ch0 "Prologue" e ch1
  "Chapter 0" são o mesmo trecho em duas traduções (o site publicou os dois).
- **Capítulos-parte** "_1/_2" e títulos com numeração da obra original (Episode N, "Chapter 82" no 84).
- **Side chapters** numerados em sequência: Mother of Learning 109–112 são "Chapter Chapter
  ch-au-N: The AU Chapter …" (título cru do site, mantido).
- 10 novels recém-cadastradas com **0 capítulos** (ex. `/manga/radiant-blade-of-the-wilderness-novel/`)
  → `chapters: 0`, `data[0].chapters: []`, sem erro.
- Títulos "N/A" (Reverend Insanity cap. 1 e vários) → `Chapter <index>`.

## 7. Capítulos bloqueados / pagos

- **Não existem no site hoje**: nada de moedas, VIP, early access ou paywall em novel. A API não tem
  campo de bloqueio; as 42 páginas de capítulo amostradas tinham o texto inteiro no HTML. O único
  "unlock all chapters" é o texto do modal de cadastro grátis, presente em toda página.
- Detecção defensiva (pra quando aparecer), **sem nunca tentar contornar/logar/pagar**:
  - lista: item com flag verdadeira (`locked`, `is_locked`, `premium`, `is_premium`, `paid`, `vip`,
    `early_access`, `requires_login`, `coins`/`price`/`cost` > 0), `status` com lock/premium/paid/early,
    ou título começando com 🔒 / `[Locked]` / `(Premium)` → **fora de `data`**, contado em
    `lockedChapters` e listado em `lockedList` (`{index, url, title}`);
  - página: sem `.reader-text` mas com `#reader-media`/`#access-denied-container` →
    `Error("RoliaScan: capítulo restrito ou sem texto no HTML …")`; texto curto (≤ 3 parágrafos) com
    "this chapter is locked", "unlock this chapter", "coins to read", "early access", "log in to read"…
    → `Error("RoliaScan: capítulo bloqueado …")`.
- Campos extras devolvidos por `readNovelInfo`: `lockedChapters`, `lockedList`, `skippedChapters`,
  `skippedList`, `siteChapterTotal` (`total` da API) e `siteDeclaredChapters` (JSON-LD da página).
  Invariante: `chapters + lockedChapters + skippedChapters === siteChapterTotal`.

## 8. Limpeza do texto

Amostra: 42 capítulos de 33 novels (antigas e novas, populares e obscuras, começo/meio/fim;
5.322 parágrafos). O texto já vem limpo: só `<p>` dentro de `.reader-text`, nenhum anúncio,
script, link ou marca d'água **dentro** do texto. Só 9 dos 42 capítulos perderam algum parágrafo, e
só o que está abaixo.

Removido (por parágrafo inteiro, com teto de tamanho):

| Padrão | Exemplo real | Onde |
|---|---|---|
| crédito de tradução/edição (qualquer posição, ≤ 160 chars) | `Translator: AtlasStudios Editor: AtlasStudios` | Lord of the Mysteries, todo capítulo |
| assinatura "By:" (só nos 4 primeiros parágrafos) | `By: xImpulse` | Damn Reincarnation cap. 1 |
| cabeçalho repetido no topo `Chapter/Ch./Episode N …` | `Episode 89: Partner (2)`, `Chapter 16: 374.5`, `Chapter 497.20 – Side Story 6 Part 3` | Kidnapped Dragons 274, TBATE 377, Myst Might Mayhem 517 |
| cabeçalho `Prologue`/`Epilogue` no topo | `Prologue`, `Prologue – There are three ways to survive in a ruined world.` | Regressor ch1, ORV ch1 |
| cerca de código markdown vazada | <code>```</code> | Immortality Through Array Formations 458 (2×) |
| comentário HTML | `<!-- -->` no meio do parágrafo | Shadow Slave, 30 Years…, Mage in Camouflage… |
| atributos e tags não-inline | `class`, `style`, `<span>`, `<a>` (fica o texto) | defensivo |
| (defensivo, não visto) anúncio/script/iframe/`ins`/`.rolia-ad-slot`/`[data-ad-zone]`, parágrafo vazio, linha só com URL, promo curta (≤ 300) com patreon.com/ko-fi.com/discord.gg/paypal.me/roliascan/"read the latest chapters at"/"join our discord"/"this chapter is uploaded first at" | — | — |

Mantido de propósito (é história ou faz parte da obra):
- **Notas do tradutor/rodapés**: marcador `[1]` no texto e a nota no fim
  (`1. Rai came up in ch 338 and is a nickname given to Raimira 👈`, Damn Reincarnation 396). Explicam
  termos da obra; a paridade 1:1 é entre o nosso bruto e a tradução, então não atrapalha.
- Separadores e marcas de cena: `* * *`, `- break -`, `3.`, `– Finished –`, `< … > End`.
- Mensagens de sistema entre colchetes (`[The 50th floor is now open.]`), onomatopeias, `“....”`.
- Nota do autor no fim (Mother of Learning 112: "One of my earlier ideas for the story…") — não dá pra
  distinguir de história com regra precisa; fica.
- Cabeçalho que é só o título sem "Chapter N" (Mother of Learning cap. 1 começa com
  `Good Morning Brother`, igual ao título "1. Good Morning Brother"): a página do capítulo não tem o
  título pra comparar e uma heurística de "linha curta sem pontuação" derrubaria subtítulos reais
  (`Flame of the Abyss (3)`) — fica. Custo: um parágrafo duplicado com o nome, sem quebrar paridade.

Saída: `<p>…</p>` em sequência (inline preservado: `em i strong b u s sup sub br`), depois o mesmo
pós-processamento do mvlempyr: `.replace(/"/g, "'").replace(/\n/g, '')`. Atenção: isso troca
**aspas retas** do texto por apóstrofo (`"Hi"` → `'Hi'`); aspas curvas (“ ”), as mais comuns aqui,
não mudam. Conteúdo vazio, quadrinho, restrito ou bloqueado → `Error` em português, nunca string vazia.

## 9. Testes

```bash
cd mahou-crawler
node test/roliascan.test.js            # offline: 22 testes, só fixtures
node test/roliascan.test.js --live     # + ~6 requests reais (1,5 s entre eles)
node -e "require('module-alias/register'); require('./src/source/en/roliascan.js')"   # carrega sem rede
```

Fixtures (`test/fixtures/roliascan/`, ~88 KB): página da novel The Martial Way e da manhwa
"Omniscient First-Person's Viewpoint" (slug `-novel`), 9 capítulos reais aparados (LOTM 1, Kidnapped
Dragons 274, Immortality 458, Myst Might Mayhem 517, Damn Reincarnation 1 e 396, ORV 1, Shadow
Slave 3241, capítulo de manhwa), itens reais da API de capítulos + itens `"_synthetic": true`
(duplicado, decimal, pt-br, imagem, trancado, 🔒), páginas da API da Martial Way pra paginação,
listagem do `/load` (+ manhwa sintética) e o bloco de novels da `/home/`.

## 10. Verificação ao vivo (18/12/2026)

| Obra | Situação | capítulos | API total | página | requests | 1º / último |
|---|---|---|---|---|---|---|
| Shadow Slave | longa, ongoing | 3241 | 3241 | 3241 | 8 | `ch1-101688` / `ch3241-369886` |
| The Regressor and the Blind Saint | cap. 0, buracos 211/259/276, completa | 276 | 276 | 276 | 2 | `ch0-343716` / `ch278-166424` |
| Mother of Learning | completa, buraco 84 | 111 | 111 | 111 | 2 | `ch1-126469` / `ch112-126589` |
| Radiant Blade of the Wilderness | nova, 0 capítulos | 0 | 0 | — | 2 | — |
| The Martial Way (`--live`) | ongoing | 65 | 65 | 65 | 2 | `ch1-438548` / `ch65-438614` |
| `omniscient-first-person-s-viewpoint-novel` | **manhwa** | rejeitada: "esta obra não é novel (tipo: manhwa)" | | | 1 | |

Corpos: Shadow Slave 1 (96 parágrafos) e 3241 (85), Regressor 0 (19) e 278 (177), Mother of
Learning 1 (172), Martial Way 2 (120) — sem lixo. `searchNovel('')` = 187 novels (8 requests),
`searchNovel('reincarnation')` = 8 (1 request), latest = 15; todos dentro do catálogo de novels.
Nenhum capítulo trancado existe pra testar ao vivo (ver §7).

## 11. Riscos conhecidos

- **Seletores Tailwind**: o parser evita classes (usa `h1`, JSON-LD, `body[data-manga-id]`,
  `#description-content-tab`, `.reader-text`, `#novels-slider-container`), mas mudança de tema quebra.
  O teste offline pega regressão de parser; o `--live` pega mudança do site.
- **API `/auth/manga-chapters`** é "limitada por IP no nginx" (comentário do próprio site). 187 chamadas
  a cada 2 s não tomaram 429; o provider espaça 350 ms e usa concorrência 2. A obra mais longa
  (The Mech Touch, 6883) custa 15 requests numa leva.
- O site é um **agregador** (conteúdo importado de outros sites): buracos, prólogos duplicados,
  títulos com numeração de outra fonte. O index do site é estável, mas o conteúdo de um número pode
  ser trocado pelo site (re-upload com outro id = outra URL, novo item na lista).
- Se o site passar a publicar o **mesmo número por dois grupos**, só o de menor id entra (decisão
  de estabilidade); o outro aparece em `skippedList`.
- `chapter` nos resultados de busca é sempre `null` (a listagem não informa); o latest informa.
- Latest confia no bloco "Recently Added Novels" (montado só com novels); não há segunda trava por
  tipo ali (custaria 8 requests do catálogo). Conferido ao vivo: 15/15 eram novels.
- Página de capítulo com o select de todos os capítulos chega a 1,5 MB (The Mech Touch) — só banda.
- Mirror `roliascans.org` (do sitemap) não é aceito pelo provider.

## 12. Decisões para o dono

1. **Capas em `/content/media/`** (proibido no robots.txt para crawlers, motivo "budget"). Hoje a URL
   é devolvida e o `/api/image` baixa sob demanda. Manter, ou devolver `coverUrl: null`?
2. **Notas do tradutor** ficam no texto (rodapés `[1]` + nota no fim). Se a revisão preferir sem,
   dá pra remover a nota final por padrão (`^\d+\.\s.+` depois de um `[n]` no texto).
3. **Nota do autor no fim** (Mother of Learning) e **cabeçalho só com título** (MoL "Good Morning
   Brother") ficam — remover exigiria heurística arriscada ou 1 request extra por capítulo.
4. **Duplicados por grupo**: hoje fica o mais antigo (menor id). Alternativa: preferir um grupo.
