const axios = require('axios');
const cheerio = require('cheerio');
const { processarNotasIllusia } = require('./illusia-footnotes');
const BaseProvider = require('@/template/BaseProvider');  // Assumindo que BaseProvider é uma classe base similar a Crawler no Python

class IllusiaProvider extends BaseProvider {
    constructor() {
        super('illusia', 'https://illusia.com.br', 'novel');
        this.searchUrl = `${this.baseUrl}?s=%s&post_type=fcn_story&sentence=0&orderby=modified&order=desc&age_rating=Any&story_status=Any&miw=0&maw=0&genres=&fandoms=&characters=&tags=&warnings=&authors=&ex_genres=&ex_fandoms=&ex_characters=&ex_tags=&ex_warnings=&ex_authors=`;
    }

    initialize() {
        this.cleaner = {
            badCss: [
                "div.padSection",
                "div#padSection",
            ]
        };
    }

    async searchNovel(query) {
        query = query.toLowerCase().replace(" ", "+");
        const searchUrl = this.searchUrl.replace('%s', query);
        const { data } = await axios.get(searchUrl);
        const $ = cheerio.load(data);

        const results = [];
        $('#search-result-list .card ').each((i, tab) => {
            const a = $(tab).find('h3 a');
            const imageURL = $(tab).find('a img').attr('src');
            results.push({
                url: a.attr('href') ? this.getFullUrl(a.attr('href')) : '',
                title: a.text().trim(),
                imageURL: imageURL,
            });
        });

        console.log(results)

        return results;
    }

    // Ficha da obra. Layout atual da Illusia (dez/2026): blocos "illusia-single-story__*";
    // o layout antigo do Fictioneer (story__identity-*, story__summary) fica de reserva.
    // - author: só o autor original (crédito "por ..."); tradução, capa e outros vão em credits;
    // - genres: só a taxonomia de gênero; nacionalidade e tags vêm em campos próprios;
    // - status: texto do site (Ativa, Concluída, Hiato, Cancelada...); statusCode: o valor em
    //   inglês do tema (Ongoing, Completed, Hiatus, Canceled, Oneshot);
    // - type: a página não diz se é light ou web novel; a Illusia só publica novel em texto.
    readStoryMeta($) {
        const limpa = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const unicos = (lista) => [...new Set(lista.map(limpa).filter(Boolean))];
        const textos = (sel, ctx) => (ctx ? ctx.find(sel) : $(sel)).map((_, el) => $(el).text()).get();

        const title = limpa($('h1.illusia-single-story__title').first().text())
            || limpa($('.story__identity-title').first().text())
            || limpa($('meta[property="og:title"]').attr('content'));

        const capa = $('.illusia-single-story__cover-figure a[href]').first().attr('href')
            || $('.illusia-single-story__cover-img').first().attr('src')
            || $('.story__header .story__thumbnail a').first().attr('href')
            || $('meta[property="og:image"]').attr('content')
            || '';
        const coverUrl = capa ? this.getFullUrl(capa.trim()) : '';

        // Créditos: "por <autor>" e, ao lado, "Tradução: X · Capa: Y · Revisão: Z"
        const creditos = $('.illusia-single-story__credits').first();
        let author = unicos(textos('a', creditos.find('.illusia-single-story__credits-primary')));
        if (!author.length) {
            const semLink = limpa(creditos.find('.illusia-single-story__credits-primary').text()).replace(/^por\s+/i, '');
            if (semLink) author = [semLink];
        }
        if (!author.length) author = unicos(textos('.story__identity-meta .author'));

        const credits = {};
        let papel = 'Outros';
        creditos.find('.illusia-single-story__credits-secondary').contents().each((_, no) => {
            if (no.type === 'text') {
                const m = /([^:·]+):\s*$/.exec(no.data || '');
                if (m) papel = limpa(m[1]);
            } else if (no.type === 'tag') {
                const nome = limpa($(no).text());
                if (!nome) return;
                credits[papel] = credits[papel] || [];
                if (!credits[papel].includes(nome)) credits[papel].push(nome);
            }
        });
        const translators = unicos(Object.entries(credits).filter(([k]) => /tradu/i.test(k)).flatMap(([, v]) => v));

        // Taxonomias: cada pílula traz a classe _taxonomy-<tipo>
        const artigo = $('article.story__article').first();
        const escopo = artigo.length ? artigo : $.root();
        const pilulas = (tipo) => unicos(escopo.find(`a.tag-pill._taxonomy-${tipo}`).map((_, el) => $(el).text()).get());
        const genres = pilulas('genre');
        const tags = pilulas('post_tag');
        const nationality = pilulas('fandom')[0] || '';
        const warnings = unicos(escopo.find('a.tag-pill').filter((_, el) => /_taxonomy-[a-z_]*warning/.test($(el).attr('class') || '')).map((_, el) => $(el).text()).get());

        // Status: texto do site + código do tema (data-status ou classe _ongoing/_completed...)
        const statusEl = $('.story__meta .story__status').first();
        const badge = $('.illusia-single-story__badge').filter((_, el) => /\b_(ongoing|completed|oneshot|hiatus|canceled|cancelled)\b/.test($(el).attr('class') || '')).first();
        const status = limpa(statusEl.text()) || limpa(badge.text());
        const CODIGOS = { ongoing: 'Ongoing', completed: 'Completed', oneshot: 'Oneshot', hiatus: 'Hiatus', canceled: 'Canceled', cancelled: 'Canceled' };
        const classe = /\b_(ongoing|completed|oneshot|hiatus|canceled|cancelled)\b/.exec(`${statusEl.attr('class') || ''} ${badge.attr('class') || ''}`);
        const statusCode = limpa($('.story__meta-checkmark[data-status]').first().attr('data-status')) || (classe ? CODIGOS[classe[1]] : '');

        // Classificação etária: texto do site (Livre, Explícito...) e data-age-rating do artigo
        const ageRating = limpa($('.story__meta .story__rating').first().text());
        const idade = limpa(artigo.attr('data-age-rating')).toLowerCase();
        const adult = idade === 'adult' || /expl[ií]cito|adulto|\+\s*18/i.test(ageRating);

        // Sinopse: um parágrafo por <p>, separados por linha em branco; <br> vira quebra de linha
        let caixa = $('.illusia-single-story__description').first();
        if (!caixa.length) caixa = $('.story__summary').first();
        const blocos = [];
        const paras = caixa.find('p');
        (paras.length ? paras : caixa).each((_, el) => {
            const p = $(el).clone();
            p.find('br').replaceWith('\n');
            const t = p.text().split('\n').map(limpa).filter(Boolean).join('\n');
            if (t) blocos.push(t);
        });
        const synopsis = blocos.join('\n\n');

        return { title, coverUrl, author, translators, credits, genres, tags, warnings, nationality, status, statusCode, type: 'Novel', ageRating, adult, synopsis };
    }

    async readNovelInfo(novelUrl) {
        try {
            this.novelUrl = novelUrl;
            console.debug("Visiting", this.novelUrl);
            const { data } = await axios.get(this.novelUrl);
            const $ = cheerio.load(data);

            const ficha = this.readStoryMeta($);

            const volumes = [];
            
            $('.chapter-group').each((index, element) => {
                let titulo = $(element).find('button span').text().trim() || 'Volume 0';
                const chapters = [];
                const usedIndices = new Set(); // Track used indices within this volume
                let volumeChapterCounter = 1; // Volume-specific counter for handling duplicates

                // Extract volume number from title if it exists
                const volumeMatch = titulo.match(/(Volume\.|Vol\.|Volume|Volúme|Parte)\s*(\d+)/i);
                
                // If there's only one chapter group, keep volume as 0, otherwise number sequentially from 1
                const totalGroups = $('.chapter-group').length;
                const volumeNumber = totalGroups === 1 ? 0 : (index + 1);

                $(element).find('.chapter-group__list-item').each((chIndex, chElement) => {
                    const chapterUrl = $(chElement).find('a').attr('href');
                    const chapterNum = $(chElement).find('a').text().trim();
                    const chapterTitle = $(chElement).find('a').text().trim();

                    // Skip non-chapter elements
                    if (!chapterUrl || $(chElement).hasClass('_folding-toggle')) return;

                    const capMatch = chapterNum.match(/(Cap\.|Chap\.|Capítulo|Capitulo)\s*(\d+)/i);
                    const extraMatch = chapterNum.match(/(Extra) (\d+)/);
                    
                    // Try to extract natural chapter number, defaulting to sequential counter
                    let chapterIndex = parseInt(capMatch ? capMatch[2] : extraMatch ? extraMatch[2] : '', 10);
                    
                    // If no valid number was found or number is already used in this volume, use sequential counter
                    if (isNaN(chapterIndex) || usedIndices.has(chapterIndex)) {
                        chapterIndex = volumeChapterCounter++;
                    } else {
                        // Valid number, mark it as used
                        usedIndices.add(chapterIndex);
                        volumeChapterCounter = Math.max(volumeChapterCounter, chapterIndex + 1);
                    }

                    let chapterData = {
                        capitulo: chapterNum,
                        name: chapterTitle,//.includes(':')
                            //? chapterTitle.replace(/^[^:]*:\s*/, '').trim()
                            //: chapterTitle.includes('-')
                            //? chapterTitle.replace(/^[^-]*-\s*/, '').trim()
                            //: chapterTitle,
                        url: chapterUrl,
                        index: chapterIndex,
                        volume: volumeNumber
                    };
                    chapters.push(chapterData);
                });

                volumes.push({
                    name: titulo,
                    slug: this.slugifyString(titulo),
                    chapters: chapters
                });
            });

            $('.eplister.eplisterfull ul li').each((index, element) => {
                const chapterData = this.parseChapterItem($, element);
                const volumeIndex = chapterData.volume ? this.findVolumeIndex(volumes, chapterData.volume) : 0;

                if (volumeIndex >= 0) {
                    volumes[volumeIndex].chapters.push(chapterData);
                } else {
                    // Caso especial para capítulos que não pertencem a um volume específico
                    if (volumes.length === 0) {
                        volumes.push({
                            name: "Capítulos",
                            slug: this.slugifyString("Capítulos"),
                            chapters: [chapterData]
                        });
                    } else {
                        volumes[0].chapters.push(chapterData);
                    }
                }
            });

            const novelData = {
                title: ficha.title,
                coverUrl: ficha.coverUrl,
                titles: ficha.title ? [ficha.title] : [],
                author: ficha.author,
                translators: ficha.translators,
                credits: ficha.credits,
                genres: ficha.genres,
                tags: ficha.tags,
                warnings: ficha.warnings,
                nationality: ficha.nationality,
                status: ficha.status,
                statusCode: ficha.statusCode,
                type: ficha.type,
                ageRating: ficha.ageRating,
                adult: ficha.adult,
                synopsis: ficha.synopsis,
                chapters: volumes.reduce((total, volume) => total + volume.chapters.length, 0),
                volumes: volumes.length,
                data: volumes,
            };

            return novelData;
        } catch (error) {
            console.error("Erro ao buscar o conteúdo:", error.message);
            throw error;
        }
    }

    async downloadChapterBody(url, processImage = false) {
        const response = await axios.get(this.getFullUrl(url));
        const html = response.data;
        const $ = cheerio.load(html);

        $('img').each(function () {
            const src = $(this).attr('src');
            const alt = $(this).attr('alt') || '';  // Use um valor padrão vazio se o atributo alt não estiver presente

            // Remova todos os atributos
            for (let attribute of this.attributes) {
                $(this).removeAttr(attribute.name);
            }

            // Adicione apenas os atributos src e alt
            $(this).attr('src', src);
            $(this).attr('alt', alt);

            // Adicione a classe do Tailwind para centralizar
            $(this).addClass('mx-auto');
        });

        // Remover elementos com classe "hidden"
        $('.hidden').remove();

        // Remover elementos cujo texto comece com "Cap" ou "Traduto"
        $('p').each(function () {
            const text = $(this).text().trim();
            if (text.startsWith('Capitulo') || text.startsWith('Capítulo') || text.startsWith('Cap.') || text.startsWith('Revisado') || text.startsWith('Traduto')) {
                $(this).remove();
            }
        });

        // Remover elementos indesejados
        $('.epcontent.entry-content div.kln, .epcontent.entry-content div.klnmid').remove();
        $('div.padSection#padSection').remove();  // Remover <div class="padSection" id="padSection">
        $('p').removeAttr('style').removeAttr('data-mce-style').removeAttr('data-p-id');

        // Notas de rodapé: boas viram "[N]" + parágrafo no fim; recado da plataforma é removido
        const notas = processarNotasIllusia($);
        if (notas.total) console.log(`[illusia] notas: ${notas.total} (mantidas ${notas.mantidas}, removidas ${notas.removidas}, revisar ${notas.revisar.length})`);

        let chapterContent = $('#chapter-content').html();

        console.log(chapterContent)

        if (processImage) {
            let processContent = await this.processImagesInContent(chapterContent);
            return { content: processContent.replace(/"/g, "'").replace(/\n/g, ''), notas };
        }
        return { content: chapterContent.replace(/"/g, "'").replace(/\n/g, ''), notas };
    }

    // title, url, image, chapter
    async getLatestReleases() {
        try {
            // Make concurrent requests for both pages
            const [page1Response, page2Response, page3Response, page4Response] = await Promise.all([
                axios.get(this.baseUrl + '/?s=&post_type=fcn_story&sentence=0&orderby=modified&order=desc&age_rating=Any&story_status=Any&miw=0&maw=0&ex_fandoms=1831'),
                axios.get(this.baseUrl + '/page/2/?s=&post_type=fcn_story&sentence=0&orderby=modified&order=desc&age_rating=Any&story_status=Any&miw=0&maw=0&ex_fandoms=1831'),
                axios.get(this.baseUrl + '/page/3/?s=&post_type=fcn_story&sentence=0&orderby=modified&order=desc&age_rating=Any&story_status=Any&miw=0&maw=0&ex_fandoms=1831'),
                axios.get(this.baseUrl + '/page/4/?s=&post_type=fcn_story&sentence=0&orderby=modified&order=desc&age_rating=Any&story_status=Any&miw=0&maw=0&ex_fandoms=1831'),
            ]);

            const latestReleases = [];

            // Process both pages
            [page1Response.data, page2Response.data, page3Response.data, page4Response.data].forEach(data => {
                const $ = cheerio.load(data);

                $('#search-result-list .card').each((index, element) => {
                    const title = $(element).find('.card__title a').text().trim();
                    const url = $(element).find('.card__title a').attr('href');
                    const imageUrl = $(element).find('.card__image img').attr('src');
                    const chapter = $(element).find('.card__link-list-item:last-child .card__link-list-link').text().trim();

                    if (url && title && imageUrl && chapter) {
                        latestReleases.push({
                            title: title,
                            url: url,
                            imageUrl: imageUrl,
                            chapter: chapter
                        });
                    }
                });
            });

            return latestReleases;
        } catch (error) {
            console.error("Erro ao buscar os releases mais recentes:", error.message);
            throw error;
        }
    }

}

module.exports = new IllusiaProvider();