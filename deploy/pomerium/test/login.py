#!/usr/bin/env python3
"""Log in to Pomerium through the seeded Keycloak realm and print the session cookie."""

import html
import http.cookiejar
import re
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request


def login(start_url: str, username: str, password: str, cafile: str) -> str:
    context = ssl.create_default_context(cafile=cafile)
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(
        urllib.request.HTTPSHandler(context=context),
        urllib.request.HTTPCookieProcessor(jar),
    )
    url = start_url
    payload = None
    last_status = 0
    last_body = ""
    for _ in range(15):
        request = urllib.request.Request(url, data=payload)
        try:
            response = opener.open(request, timeout=30)
            last_status = response.status
            last_body = response.read().decode("utf-8", "replace")
            url = response.geturl()
        except urllib.error.HTTPError as error:
            last_status = error.code
            last_body = error.read().decode("utf-8", "replace")
            url = error.geturl()
        payload = None
        if 'name="username"' in last_body:
            match = re.search(r'<form[^>]*action="([^"]+)"', last_body, re.I)
            if match is None:
                raise SystemExit("Keycloak form had no action")
            action = html.unescape(match.group(1))
            url = urllib.parse.urljoin(url, action)
            payload = urllib.parse.urlencode(
                {"username": username, "password": password, "credentialId": ""}
            ).encode()
            continue
        if last_status in {301, 302, 303, 307, 308}:
            continue
        break
    cookie = next((item.value for item in jar if item.name == "_pomerium"), "")
    if cookie == "":
        text = re.sub(r"\s+", " ", re.sub("<[^>]+>", " ", last_body))[:500]
        names = ",".join(sorted({item.name for item in jar}))
        raise SystemExit(f"no Pomerium cookie after login status={last_status} cookies={names} body={text}")
    return cookie


def main() -> None:
    start_url, username, password, cafile = sys.argv[1:5]
    print(login(start_url, username, password, cafile))


if __name__ == "__main__":
    main()
