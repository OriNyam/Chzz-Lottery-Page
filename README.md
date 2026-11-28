# 치지직 추첨기: FAIR VOTE

치지직 채팅 참여자를 대상으로 추첨하는 Cloudflare Pages용 웹 앱입니다.

## 주요 기능

- 치지직 채널 URL 또는 채널 ID 등록
- 채팅 참여자 모집, 구독자 전용 추첨, 기존 당첨자 제외
- 당첨자 전용 채팅창 표시 및 한국어 기본 음성 TTS 재생
- 치지직 OAuth 로그인 시 본인 채널의 공식 API 채팅으로 추첨·투표 진행

## 치지직 로그인 설정

비로그인 상태에서는 기존 채널 등록·변경과 공개 채팅 수집을 그대로 사용합니다.
우상단 **치지직 로그인**으로 로그인하면 로그인한 채널로 고정되며, 공식 API만 사용합니다.
로그아웃하면 기존에 브라우저에 저장했던 비로그인 채널로 돌아갑니다.

치지직 개발자센터에서 이 추첨 페이지용 애플리케이션을 등록하고 다음 권한을 설정합니다.
미니게임의 인증 구현 흐름만 참고하며, 해당 프로젝트의 비밀값이나 로그인 쿠키를 공유하지 않습니다.
로그아웃 시 같은 치지직 앱·계정의 토큰이 폐기되므로 미니게임과 Client ID를 공유하지 않습니다.

개발자센터의 **API Scope 선택** 화면에 표시된 이름을 기준으로 선택합니다.

| 화면의 권한 이름 | 필요 여부 | 용도 |
| --- | --- | --- |
| `채널 정보 조회` | 필수 | 채널 정보와 구독자 목록 조회, 구독자 전용 추첨 |
| `유저 조회` | 필수 | 로그인한 사용자의 채널 ID·이름 확인 |
| `채팅 메시지 조회` | 필수 | 공식 채팅 수신, 추첨·투표·당첨자 채팅창 |
| `후원 조회` | 후원 기능 사용 시 | 후원 메시지 수신 |

공식 문서의 `유저 정보 조회`, `채널 구독자 조회`는 위 화면에서 각각 `유저 조회`,
구독자 등을 포함하는 `채널 정보 조회` 항목에 해당합니다.
`구독 조회`는 새 구독 이벤트 알림용이며, 현재 구현은 구독자 목록 API를 사용하므로 필요하지 않습니다.
채팅 쓰기·방송 설정 변경·스트림키·활동제한·관리자 권한도 사용하지 않습니다.

운영 콜백 URL은 `https://vote.nyamlovelove.org/api/auth/callback`입니다.
미리보기·로컬 환경은 사용할 주소를 별도로 등록해야 합니다.
로그인은 본인 채널만 허용하며 다른 채널 ID를 입력해 공식 API를 연결할 수 없습니다.

Cloudflare Pages 프로젝트의 해당 환경에 다음 Secrets/변수를 설정합니다.

| 이름 | 값 |
| --- | --- |
| `CHZZK_CLIENT_ID` | 치지직에서 발급한 Client ID |
| `CHZZK_CLIENT_SECRET` | 치지직에서 발급한 Client Secret |
| `CHZZK_SESSION_SECRET` | 32자 이상의 충분히 긴 무작위 비밀 문자열 |
| `CHZZK_REDIRECT_URI` | 등록한 콜백 URL. 생략하면 요청 출처의 `/api/auth/callback` |

인증값은 Vite의 `VITE_*` 변수에 넣지 않습니다. Access Token과 Refresh Token은 전용
Cloudflare Durable Object의 SQLite 저장소에 암호화해서 보관합니다. 브라우저의 HttpOnly 쿠키에는
무작위 세션 ID와 위변조 방지 서명만 남기며, 토큰이나 채널 정보를 넣지 않습니다.
실제 세션 ID는 JavaScript 응답·저장소에도 전달하지 않습니다. Secret을 바꾸면 기존 로그인이 만료됩니다.
설정이 없는 환경에서도 비로그인 추첨은 사용할 수 있습니다.

### 서버 세션 저장소

- Pages 프로젝트: `chzz-lottery-page`
- 인증 저장소 Worker: `chzz-lottery-auth`
- Durable Object 클래스: `LotteryAuthStore` / Pages 바인딩: `AUTH_STORE`
- 브라우저 세션별로 별도의 SQLite Durable Object를 사용하며 시참 미니게임 저장소와 공유하지 않습니다.
- 저장소 Worker는 공개 URL을 제공하지 않으며 Pages 서버의 바인딩으로만 호출합니다.
- 로그인 state의 소비·완료·취소, 로그아웃 시 세션 폐기, 일회용 Refresh Token 갱신을 서버에서 관리합니다.
- 로그아웃은 서버 세션부터 무효화합니다. 치지직 토큰 폐기가 실패해도 이전 쿠키로 다시 접근할 수 없습니다.
- 기존 토큰 쿠키 형식은 수용하지 않습니다. 이 변경 배포 후 기존 사용자는 한 번 다시 로그인해야 합니다.

저장소 Worker를 먼저 배포한 뒤 Pages를 배포합니다.

```sh
npm run deploy:auth
npm run deploy:pages
```

`wrangler.auth.jsonc`는 저장소 Worker와 SQLite 마이그레이션을, `wrangler.toml`은 Pages의 외부
Durable Object 바인딩을 정의합니다. 기존 Client ID·Secret·세션 암호화 키는 Pages의 Secret을 그대로
사용하므로 저장소 Worker에 값을 복사해서 등록할 필요가 없습니다. 운영의 모델 URL 등 기존 변수도 유지합니다.

로컬 입력 파일 `.dev.vars`의 `CHZZK_CLIENT_ID=""`, `CHZZK_CLIENT_SECRET=""`에 발급받은 값을 넣습니다.
세션 암호화 키는 로컬 파일에 미리 생성했습니다. 이 파일은 Git에서 제외됩니다.
새 체크아웃에서는 `.dev.vars.example`을 `.dev.vars`로 복사하고 세션 키도 생성합니다.
로컬 OAuth 테스트는 터미널 하나에서 `npm run dev:auth`로 저장소를 실행하고,
다른 터미널에서 `npm run dev:pages`를 실행합니다. 운영 Pages에는 위 항목을 별도로 등록해야 합니다.
`npm run dev`는 기존 공개 API 프록시 개발용이며 OAuth 서버 경로는 실행하지 않습니다.
Vite 개발 서버는 `.dev.vars` 계열 파일의 HTTP 접근을 차단합니다.
실제 계정 로그인·권한 동의·성인 설정 방송 채팅 수신은 앱 설정 후 별도로 확인해야 합니다.

공식 채팅과 당첨자 채팅창은 브라우저 탭 안에서 하나의 소켓을 공유합니다.
구독자 목록을 연결 시점과 연결 중 주기적으로 갱신하며, 조회 권한이 없으면 명확한 오류를 표시합니다.
인증 만료나 공식 연결 실패 시 공개 수집으로 자동 전환하지 않습니다.

공식 계약: [OAuth 인증](https://chzzk.gitbook.io/chzzk/chzzk-api/authorization),
[채팅 세션](https://chzzk.gitbook.io/chzzk/chzzk-api/session),
[채널·구독자 조회](https://chzzk.gitbook.io/chzzk/chzzk-api/channel).

## 공정 추첨 방식

- 브라우저 Web Crypto API의 `crypto.getRandomValues()` 사용
- rejection sampling으로 모듈로 편향 제거
- Fisher-Yates 알고리즘으로 후보 전체 셔플
- 셔플된 배열의 첫 번째 참여자를 당첨자로 선정

슬롯 UI는 결과를 보여주는 애니메이션입니다. 당첨자는 애니메이션 시작 전에
공정 추첨 엔진에서 결정됩니다.

## Google Search Console 등록

- 사이트 주소: `https://vote.nyamlovelove.org/`
- 사이트맵: `https://vote.nyamlovelove.org/sitemap.xml`
- 크롤링 설정: `public/robots.txt` — 홈과 정적 리소스 허용, API 경로 제외
- 검색·공유 제목, 설명, 대표 주소와 `WebSite` 구조화 데이터: `index.html`

1. 변경 내용을 배포한 뒤 `/robots.txt`와 `/sitemap.xml`이 정상적으로 열리는지 확인합니다.
2. [Search Console](https://search.google.com/search-console)에 위 사이트 주소를 URL 접두어 속성으로 추가합니다.
3. 소유권 확인 화면의 HTML 태그 방식을 사용하면 Google에서 발급한 `google-site-verification` 메타태그를 `index.html`의 `<head>` 안에 그대로 추가한 뒤 재배포합니다. HTML 파일 방식을 사용하면 발급받은 파일을 이름과 내용 변경 없이 `public/`에 넣고 재배포합니다. 인증값은 계정별로 발급되므로 임의로 작성하지 않습니다.
4. 소유권 확인 후 **Sitemaps**에서 `sitemap.xml`을 제출하고 홈 URL 검사를 진행합니다.

도메인 속성을 선택하면 DNS TXT 레코드로 소유권을 확인해야 합니다. 이미 소유권이 확인된 속성은 해당 인증 방식을 유지하면 됩니다. [Google 소유권 확인 안내](https://support.google.com/webmasters/answer/9008080?hl=ko)

현재 탭은 독립 URL이 없는 앱 내부 상태이므로 사이트맵에는 홈만 포함합니다. 도메인을 변경할 때는 `index.html`, `public/robots.txt`, `public/sitemap.xml`의 주소를 함께 수정합니다.
