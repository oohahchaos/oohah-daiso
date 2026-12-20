# -*- coding: utf-8 -*-
"""다이소 아기 교구 주간 자동 빌드.

1. 다이소몰 공식 검색(SearchGoods)에서 유아 교구 키워드로 신상품을 찾는다.
   - 유아/완구 대분류 · newPdYn=Y(신상) · 판매중 · 5,000원 이하 · 숫자 품번(대용량 박스 품번 B… 제외)
   - data/catalog.json 에 없는 품번이고, 같은 이름이 이미 없어야 한다
   - 교구가 아닌 품목(반려동물·화장품·생활잡화 등)과 시즌 장식/액세서리는 제외
2. 새 품목마다 다이소 CDN 사진을 받아 140×140 WebP Base64 썸네일을 만들어 data/thumbs.json 에 넣는다.
3. 월령·발달영역·놀이 팁·주의 문구를 붙여 data/catalog.json 에 추가하고
   site/index.html 을 다시 빌드한다(scripts/build_site.py).

사용: python3 scripts/weekly_update.py [--dry-run] [--max-new N]
"""
import base64
import io
import json
import os
import re
import sys
import time

import requests
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

import build_site  # noqa: E402
import classify  # noqa: E402

CATALOG = os.path.join(ROOT, "data", "catalog.json")
THUMBS = os.path.join(ROOT, "data", "thumbs.json")

SEARCH_URL = "https://www.daisomall.co.kr/ssn/search/SearchGoods"
CDN_BASE = "https://cdn.daisomall.co.kr"
UA = ("Mozilla/5.0 (Linux; Android 14; SM-S928N) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36")
HEADERS = {
    "User-Agent": UA,
    "Referer": "https://www.daisomall.co.kr/",
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8",
}
IMG_HEADERS = {
    "User-Agent": UA,
    "Referer": "https://www.daisomall.co.kr/",
    "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
}

PAGE_SIZE = 100
PAGES_NORMAL = 1
PAGES_BROAD = 4
MAX_NEW = 40
THUMB_SIZE = 140
THUMB_QUALITY = 50
SLEEP_BETWEEN = 0.15

# 주간 신상 조회 키워드 (유아 교구·감각놀이·퍼즐·미술·목욕놀이 중심)
KEYWORDS = [
    "유아교구", "아기교구", "교구", "감각놀이", "촉감놀이", "촉감",
    "퍼즐", "미술", "목욕놀이", "물놀이", "모래놀이", "비눗방울", "슬라임",
    "클레이", "점토", "색칠", "색칠북", "크레파스", "색연필", "물감", "만들기",
    "종이접기", "스티커북",
    "블록", "자석블록", "쌓기", "조립",
    "소꿉놀이", "주방놀이", "병원놀이", "역할놀이", "인형", "공구놀이",
    "자동차완구", "기차", "비행기", "로봇", "탈것",
    "악기", "실로폰", "드럼", "피아노", "마라카스", "탬버린",
    "보드게임", "카드게임", "도미노", "주사위", "기억력게임",
    "한글", "숫자", "알파벳", "영어", "낱말", "워크북",
    "공놀이", "줄넘기", "팽이", "볼링", "농구", "축구",
    "딸랑이", "치발기", "모빌", "매트",
    "끈꿰기", "구슬", "비즈", "집게",
    "피규어", "공룡", "동물", "곤충", "캐릭터",
    "장난감", "완구", "아기완구", "놀이",
]
BROAD_KEYWORDS = {"완구", "장난감", "블록", "인형", "미술", "놀이", "물놀이", "비눗방울", "만들기"}


def norm_name(s):
    return re.sub(r"\s+", " ", (s or "")).strip().lower()


def cdn_url(img):
    img = (img or "").strip()
    if not img:
        return ""
    if re.match(r"^https?://", img):
        return img.replace("//img.daisomall.co.kr", "//cdn.daisomall.co.kr")
    if img.startswith("//"):
        return "https:" + img.replace("//img.daisomall.co.kr", "//cdn.daisomall.co.kr")
    return CDN_BASE + (img if img.startswith("/") else "/" + img)


def search(session, keyword, page):
    """SearchGoods 1페이지 → (totalSize, docs). 실패 시 예외."""
    r = session.post(
        SEARCH_URL,
        params={"searchTerm": keyword, "cntPerPage": PAGE_SIZE, "pageNum": page},
        headers=HEADERS,
        timeout=30,
    )
    if r.status_code != 200:
        raise RuntimeError("HTTP %s" % r.status_code)
    j = r.json()
    result = ((j or {}).get("resultSet") or {}).get("result") or []
    for g in result:
        docs = g.get("resultDocuments")
        if docs is not None:
            total = g.get("totalSize")
            try:
                total = int(total)
            except (TypeError, ValueError):
                total = len(docs)
            return total, docs
    return 0, []


def pick_candidate(d, existing_ids, existing_names):
    """검색 결과 1건이 새로 추가할 만한 유아 교구인지 판정."""
    pid = str(d.get("pdNo") or "").strip()
    if not pid or not pid.isdigit():          # B… 대용량/박스 품번 제외
        return None
    if pid in existing_ids:
        return None
    if d.get("soldOutYn") == "Y":
        return None
    if d.get("exhLargeCtgrNm") != "유아/완구":
        return None
    if d.get("newPdYn") != "Y":                # 신상품만
        return None
    try:
        price = int(d.get("pdPrc") or 0)
    except (TypeError, ValueError):
        return None
    if price <= 0 or price > 5000:
        return None
    name = (d.get("exhPdNm") or d.get("pdNm") or "").strip()
    if not name or norm_name(name) in existing_names:
        return None
    if (d.get("exhSmallCtgrNm") or "") == "걸이인형":
        return None
    if classify.EXCLUDE.search(name) or classify.SKIP.search(name):
        return None
    img = d.get("pdImgUrl") or ""
    if not img:
        return None
    info = classify.classify_item(name, pid)
    if not info:
        return None
    return {
        "id": pid,
        "name": name,
        "price": price,
        "cdn": cdn_url(img),
        "info": info,
    }


def make_thumb(raw):
    """원본 이미지 바이트 → 140×140 흰 배경 WebP 바이트."""
    im = Image.open(io.BytesIO(raw))
    if im.mode in ("RGBA", "LA", "P"):
        im = im.convert("RGBA")
        bg = Image.new("RGB", im.size, (255, 255, 255))
        bg.paste(im, mask=im.split()[-1])
        im = bg
    else:
        im = im.convert("RGB")
    im.thumbnail((THUMB_SIZE, THUMB_SIZE), Image.LANCZOS)
    canvas = Image.new("RGB", (THUMB_SIZE, THUMB_SIZE), (255, 255, 255))
    canvas.paste(im, ((THUMB_SIZE - im.width) // 2, (THUMB_SIZE - im.height) // 2))
    buf = io.BytesIO()
    canvas.save(buf, "WEBP", quality=THUMB_QUALITY, method=6)
    return buf.getvalue()


def fetch_thumb(session, url):
    r = session.get(url, headers=IMG_HEADERS, timeout=30)
    if r.status_code != 200 or len(r.content) < 800:
        raise RuntimeError("image HTTP %s (%d bytes)" % (r.status_code, len(r.content)))
    return make_thumb(r.content)


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    dry_run = "--dry-run" in argv
    max_new = MAX_NEW
    if "--max-new" in argv:
        max_new = int(argv[argv.index("--max-new") + 1])

    data = json.load(open(CATALOG, encoding="utf-8"))
    items = data.setdefault("items", [])
    thumbs = json.load(open(THUMBS, encoding="utf-8")) if os.path.exists(THUMBS) else {}
    existing_ids = {str(it["id"]) for it in items}
    existing_names = {norm_name(it.get("name")) for it in items}

    sess = requests.Session()
    sess.headers.update(HEADERS)

    candidates = []
    seen = set()
    requests_ok = 0
    requests_err = 0
    errors = []
    for kw in KEYWORDS:
        pages = PAGES_BROAD if kw in BROAD_KEYWORDS else PAGES_NORMAL
        for page in range(1, pages + 1):
            try:
                total, docs = search(sess, kw, page)
                requests_ok += 1
            except Exception as e:  # 한 키워드 실패해도 나머지 계속
                requests_err += 1
                errors.append("search %s p%d: %s" % (kw, page, e))
                break
            for d in docs:
                cand = pick_candidate(d, existing_ids, existing_names)
                if not cand:
                    continue
                if cand["id"] in seen:
                    continue
                seen.add(cand["id"])
                cand["kw"] = kw
                candidates.append(cand)
            time.sleep(SLEEP_BETWEEN)
            if total <= page * PAGE_SIZE:
                break
        if len(candidates) >= max_new * 2:
            break

    added = []
    skipped_thumb = []
    for cand in candidates:
        if len(added) >= max_new:
            break
        pid = cand["id"]
        try:
            thumb = fetch_thumb(sess, cand["cdn"])
        except Exception as e:
            skipped_thumb.append({"id": pid, "name": cand["name"], "error": str(e)})
            continue
        if not dry_run:
            thumbs[pid] = base64.b64encode(thumb).decode("ascii")
        info = cand["info"]
        item = {
            "id": pid,
            "name": cand["name"],
            "price": cand["price"],
            "cdn": cand["cdn"],
            "ageBand": info["ageBand"],
            "skills": info["skills"],
            "tip": info["tip"],
            "caution": info["caution"],
        }
        added.append(item)
        existing_ids.add(pid)
        existing_names.add(norm_name(cand["name"]))
        time.sleep(SLEEP_BETWEEN)

    if added and not dry_run:
        # 신규가 생긴 날짜(KST)로 builtAt 갱신
        kst_now = time.gmtime(time.time() + 9 * 3600)
        items.extend(added)
        data["builtAt"] = time.strftime("%Y-%m-%d", kst_now)
        with open(CATALOG, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
            f.write("\n")
        with open(THUMBS, "w", encoding="utf-8") as f:
            json.dump(thumbs, f, ensure_ascii=False, indent=1)
            f.write("\n")

    build_info = None
    if not dry_run:
        build_info = build_site.build()

    summary = {
        "ok": requests_ok > 0,
        "dry_run": dry_run,
        "requests_ok": requests_ok,
        "requests_err": requests_err,
        "candidates": len(candidates),
        "added": len(added),
        "added_items": [
            {"id": it["id"], "name": it["name"], "price": it["price"],
             "ageBand": it["ageBand"], "skills": it["skills"]}
            for it in added
        ],
        "skipped_thumb": skipped_thumb,
        "total_items": len(items),
        "builtAt": data.get("builtAt"),
        "build": build_info,
        "errors": errors[:10],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=1))
    return 0 if requests_ok > 0 else 1


if __name__ == "__main__":
    sys.exit(main())
