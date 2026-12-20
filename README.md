# oohah-daiso — 다이소 아기 교구 찾기 (주간 자동 빌드)

> 공개 사이트: **https://oohah-daiso.pages.dev**
> Cloudflare Pages 프로젝트 `oohah-daiso` · 주 1회 자동 빌드 · 자동 배포 · 서버 비용 0원(GitHub Actions 공개 저장소 무료 + Cloudflare Pages 무료)

0개월부터 5세까지 다이소 유아 교구 470여 종을 월령·발달 영역·가격으로 골라 주는 카탈로그입니다.
품번·가격·매장 재고·진열 위치는 `site/_worker.js`(Cloudflare Pages advanced mode)가 다이소몰 공식 API를 중계해 실시간으로 보여 줍니다.

## 자동 업데이트

| 항목 | 값 |
| --- | --- |
| 워크플로 | `.github/workflows/weekly-update.yml` (`weekly-update`) |
| 정기 실행 | 매주 일요일 07:00 KST · `cron: '0 22 * * 6'` (UTC 토요일 22:00) |
| 수동 실행 | GitHub Actions 탭 → weekly-update → Run workflow (`workflow_dispatch`) |
| 데이터 갱신 | `scripts/weekly_update.py` |
| 사이트 빌드 | `scripts/build_site.py` |
| 배포 | `npx wrangler pages deploy site --project-name=oohah-daiso --branch=main` |
| Repo Secrets | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` |

### 주간 작업이 하는 일

1. 다이소몰 공식 검색 API(`www.daisomall.co.kr/ssn/search/SearchGoods`)를 유아 교구 키워드(유아교구·감각놀이·퍼즐·미술·목욕놀이·블록·소꿉놀이·악기·보드게임 등)로 조회합니다.
2. 아래 조건을 모두 만족하는 **신상품**만 새로 추가합니다.
   - `newPdYn = Y` (신상), 판매중(`soldOutYn != Y`), 대분류 `유아/완구`
   - 가격 500~5,000원, 숫자 품번(대용량 박스 품번 `B…` 제외)
   - 기존 카탈로그에 없는 품번·이름
   - 반려동물·화장품·생활잡화 등 비(非)교구 제외, 시즌 장식·걸이 액세서리·인형 옷 제외
3. 새 품목마다 다이소 CDN 사진을 받아 **140×140 WebP(q=50)** Base64 썸네일을 만들어 `data/thumbs.json`에 넣습니다.
4. 기존 큐레이션 규칙(`scripts/classify.py`)으로 월령·발달 영역·놀이 팁·주의 문구를 붙입니다.
5. `data/catalog.json`을 갱신하고 `site/index.html`을 다시 빌드합니다(썸네일 Base64 내장, `_worker.js`는 그대로).
6. 변경이 있으면 커밋·푸시하고, 항상 Cloudflare Pages로 배포합니다.

## 파일 구조

```
.github/workflows/weekly-update.yml   주간 실행 워크플로
scripts/weekly_update.py              신상 수집·필터·썸네일·카탈로그 갱신
scripts/build_site.py                 data/catalog.json → site/index.html
scripts/classify.py                   월령/발달영역/팁/주의 분류 규칙 (기존 472종 큐레이션 규칙)
data/catalog.json                     품목 데이터 (id·name·price·cdn·ageBand·skills·tip·caution)
data/thumbs.json                      140×140 WebP Base64 썸네일 ({품번: base64}, 472종 + 신규)
templates/index.template.html         앱 HTML 템플릿 (__CATALOG_JSON__ 자리)
site/index.html                       빌드 결과 (배포 대상)
site/_worker.js                       다이소몰 공식 API 중계 worker (변경하지 않음)
site/ads.txt                          광고주 확인 파일
```

## 로컬 실행

```bash
pip install requests pillow
python3 scripts/weekly_update.py --dry-run   # 수집만 확인 (파일 변경 없음)
python3 scripts/weekly_update.py             # 갱신 + site/index.html 빌드
python3 scripts/build_site.py                # 카탈로그 JSON → HTML만 다시 빌드
```

## 참고

- `site/_worker.js`의 `/api/*` 경로는 다이소몰 공식 API(`SearchGoods`, `selStr`, `selStrPkupStck`, `selIntPdStDispInfo`)를 같은 도메인에서 중계합니다.
- `ads.txt`의 AdSense 게시자 ID는 아직 플레이스홀더입니다(광고 미설정).
