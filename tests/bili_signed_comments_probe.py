import hashlib, json, re, time, urllib.parse, urllib.request

TAB = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
       33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
       61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
       36, 20, 34, 44, 52]
HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
           "Referer": "https://www.bilibili.com/", "Accept": "application/json"}
AID = 80433022


def get(url, params=None):
    target = url + ("?" + urllib.parse.urlencode(params) if params else "")
    request = urllib.request.Request(target, headers=HEADERS)
    with urllib.request.urlopen(request, timeout=25) as response:
        return json.loads(response.read().decode("utf-8", "replace"))


def keys():
    nav = get("https://api.bilibili.com/x/web-interface/nav")
    image = (nav.get("data") or {}).get("wbi_img") or {}
    img = image.get("img_url", "").rsplit("/", 1)[-1].split(".", 1)[0]
    sub = image.get("sub_url", "").rsplit("/", 1)[-1].split(".", 1)[0]
    raw = img + sub
    return "".join(raw[i] for i in TAB)[:32]


def sign(params, mixin):
    payload = dict(params)
    payload["wts"] = int(time.time())
    clean = {k: re.sub(r"[!'()*]", "", str(v)) for k, v in payload.items() if k != "rid"}
    text = urllib.parse.urlencode(dict(sorted(clean.items())), quote_via=urllib.parse.quote)
    payload["w_rid"] = hashlib.md5((text + mixin).encode()).hexdigest()
    return payload


mixin = keys()
print("mixin key len", len(mixin))

for name, base in (("reply/main", "https://api.bilibili.com/x/v2/reply/main"),
                   ("reply/wbi/main", "https://api.bilibili.com/x/v2/reply/wbi/main")):
    offset = ""
    total = 0
    for page in range(3):
        params = {"type": 1, "oid": AID, "mode": 3}
        if offset:
            params["pagination_str"] = json.dumps({"offset": offset}, separators=(",", ":"))
        payload = get(base, sign(params, mixin))
        data = payload.get("data") or {}
        replies = data.get("replies") or []
        cursor = (data.get("cursor") or {})
        nxt = ((cursor.get("pagination_reply") or {}).get("next_offset"))
        print(f"{name} page{page}: code={payload.get('code')} msg={payload.get('message')} "
              f"n={len(replies)} is_end={cursor.get('is_end')} next={'yes' if nxt else 'no'} "
              f"vvoucher={'yes' if data.get('v_voucher') else 'no'}")
        total += len(replies)
        if not nxt:
            break
        offset = nxt
        time.sleep(1.6)
    print("   total", total)
    time.sleep(1.6)

top = get("https://api.bilibili.com/x/v2/reply", sign({"type": 1, "oid": AID, "pn": 1, "ps": 3, "sort": 2}, mixin))
first = ((top.get("data") or {}).get("replies") or [{}])[0]
rpid = first.get("rpid")
print("sample root rpid", rpid, "rcount", first.get("rcount"))
time.sleep(1.6)
thread = get("https://api.bilibili.com/x/v2/reply/reply", sign({"type": 1, "oid": AID, "root": rpid, "next": 1, "ps": 10, "level": 1}, mixin))
tdata = thread.get("data") or {}
print("reply/reply -> code", thread.get("code"), "n", len(tdata.get("replies") or []), "page", tdata.get("page"))
