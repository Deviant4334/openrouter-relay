# OpenRouter Relay — открытие openrouter.ai из России через свой HTTPS-прокси

Проблема: сам OpenRouter (Cloudflare на его стороне) с мая 2026 блокирует российские IP:
`403 Access denied by security policy` + страница «Sorry, you have been blocked».
Zapret/WARP это не лечат: Zapret чинит DPI провайдера, а здесь блок по гео-IP у сайта;
WARP на RU поднимается через UDP, который провайдер режет.

Решение: свой HTTPS-релей на облаке вне RU. Браузер ходит на релей (HTTPS — провайдер не режет),
релей ходит на openrouter.ai уже с «не-российского» IP.

## Куда деплоить (любой вариант, все бесплатные)

1. **Vercel** — импортировать папку/репо, без настроек. Файл `index.js` с `export default {fetch}` не подойдёт для Vercel как есть: нужен `api/` handler. Проще: Cloudflare Workers или Netlify.
2. **Cloudflare Workers (рекомендуется)** — `wrangler deploy` или вставить код в Dashboard → Workers → Edit code → Deploy. URL вида `openrouter-relay.<твой-субдомен>.workers.dev`. ⚠️ Именно `workers.dev` у части провайдеров в RU режется по TLS — если не откроется, свой поддомен на Cloudflare (бесплатно) решит.
3. **Netlify** — перетащить папку в Netlify Drop, Functions автоматически. URL `*.netlify.app`.
4. **Свой VPS/сборка дома** — `RELAY_RUNTIME=node node index.js`, порт из `PORT`.

## Переменные окружения

| Переменная | Значение |
|---|---|
| `RELAY_SECRET` | (необязательно) секрет для API-путей `/api/*`. Если задан — для API нужен заголовок `x-relay-auth: <секрет>` или `?k=<секрет>` в URL, либо запрос должен идти со страницы самого релея (referer). Страницы сайта при этом открываются без секрета — секрет только от абуза API. |
| `RELAY_TARGET` | по умолчанию `https://openrouter.ai` |

## Как пользоваться

Открыть в браузере адрес релея, например `https://openrouter-relay.deviant4334.workers.dev/` —
это и будет сайт OpenRouter (логин, страницы, API-вызовы из страницы ходят через релей).

Прямые API-вызовы от программ тоже можно гонять через релей:
`https://<релей>/api/v1/models` — без ключа даст открытый список моделей (проверка живости).

## Заметки

- Релей переписывает абсолютные URL в HTML/JSON на свой origin и снимает `Domain=` у кук — иначе в браузере сайт не залогинится.
- `Host` upstream форвардится как `openrouter.ai`, Origin/Referer переписываются на upstream — иначе Cloudflare режет по CSRF/origin.
- Если страницы грузятся, а логин не сохраняется — проверь, что куки не заблокированы браузером для этого домена.
