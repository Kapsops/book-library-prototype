"""Публичный прокси только для поиска книг прототипа."""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.parse
import urllib.request

ALLOWED_ROUTES = {
    "/api/at/search", "/api/at/series", "/api/at/work",
    "/api/litres/search", "/api/litres/series", "/api/litres/work",
    "/api/yandex/search", "/api/yandex/series", "/api/yandex/book",
}


def _cors_headers():
    return {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Accept",
        "Access-Control-Max-Age": "600",
        "Cache-Control": "no-store",
        "Content-Type": "application/json; charset=utf-8",
    }


def _reply(status, body, content_type="application/json; charset=utf-8"):
    headers = _cors_headers()
    headers["Content-Type"] = content_type
    if isinstance(body, (dict, list)):
        body = json.dumps(body, ensure_ascii=False)
    return {"statusCode": status, "headers": headers, "body": body, "isBase64Encoded": False}


def handler(event, context):
    """Принять GET с ?route=/api/... и переслать его в облачную функцию библиотеки."""
    event = event or {}
    method = str(event.get("httpMethod") or "GET").upper()
    if method == "OPTIONS":
        return {"statusCode": 204, "headers": _cors_headers(), "body": "", "isBase64Encoded": False}
    if method != "GET":
        return _reply(405, {"ok": False, "error": "Только GET"})

    params = event.get("queryStringParameters") or {}
    route = str(params.get("route") or "").strip()
    if route not in ALLOWED_ROUTES:
        return _reply(404, {"ok": False, "error": "Этот адрес прототип не проксирует"})

    base = os.environ.get("BOOKLIB_FUNCTION_URL", "").rstrip("/")
    key = os.environ.get("BOOKLIB_API_KEY", "")
    if not base or not key:
        return _reply(503, {"ok": False, "error": "Поиск не настроен"})

    forwarded = {"route": route}
    for name, value in params.items():
        if name == "route" or name == "key":
            continue
        forwarded[name] = str(value)
    target = base + "?" + urllib.parse.urlencode(forwarded)
    request = urllib.request.Request(target, headers={
        "X-Booklib-Key": key,
        "Accept": "application/json",
        "Accept-Language": "ru-RU,ru;q=0.9",
        "User-Agent": "BookProtoSearch/1.0",
    })
    try:
        with urllib.request.urlopen(request, timeout=70) as response:
            body = response.read(6_000_000)
            content_type = response.headers.get("Content-Type", "application/json; charset=utf-8")
            return _reply(response.status, body.decode("utf-8", "replace"), content_type)
    except urllib.error.HTTPError as error:
        body = error.read(200_000)
        try:
            payload = json.loads(body.decode("utf-8"))
            if not isinstance(payload, dict) or "error" not in payload:
                payload = {"ok": False, "error": "Поиск ответил " + str(error.code)}
        except Exception:
            payload = {"ok": False, "error": "Поиск ответил " + str(error.code)}
        return _reply(error.code, payload)
    except Exception:
        return _reply(502, {"ok": False, "error": "Поиск временно недоступен. Попробуй ещё раз."})
