const NovelFullClassic = require('@/template/NovelFullClassic');

// novelfull.com — tema clássico original (Bootstrap, .list-truyen/.info-holder/#list-chapter).
// Tudo vem do template: lista de capítulos inteira via /ajax-chapter-option?novelId=<id> (1 request,
// conferida contra a página 1 e a paginação de 50/página), busca em /search?keyword= (20/página).
// robots.txt do .com só bloqueia /admin/ e /ajax/send-mail; sem crawl-delay.
// Estudo e decisões: docs/providers/novelfull.md.
class NovelFullProvider extends NovelFullClassic {
    constructor() {
        super('novelfull', 'https://novelfull.com', {
            concurrency: 2,
            minIntervalMs: 400,
            chaptersPerPage: 50,
            searchMaxPages: 3,
            latestPages: 1,
        });
    }
}

module.exports = new NovelFullProvider();
