# ai-office-web

AI 비서실(피클 AI × 메타 뮤즈 × 선택 제미나이) 웹 대시보드. 정적 HTML/CSS/JS 한 벌이며 GitHub Pages로 배포한다.
**이 저장소(Public)에는 어떤 비밀값도 넣지 않는다.** `config.js`에는 공개 값 두 개(`GOOGLE_CLIENT_ID`, `RELAY_URL`)만 둔다.

- 대시보드 주소(예정): https://k23k-bot.github.io/ai-office-web/
- 릴레이 서버: 별도 Private 저장소 `k23k-bot/ai-office-relay` (Render Web Service)

## 파일

| 파일 | 설명 |
| --- | --- |
| `index.html` | 화면 구조 (로그인 게이트, 탭 3개: 비서실 지시 / 에이전트 채팅방 / 프롬프트, 방 이름·MD 복사 모달) |
| `styles.css` | 스타일 — 390px 모바일 폭까지 overflow-x 없이 반응형(탭 3개도 한 줄에 들어감) |
| `app.js` | Google 로그인 게이트, API 호출, 25초/28초 폴링, 말풍선·회의 UI, 다중 회의방, 하이라이트·태그·메모, 모아 보기·MD 복사, 프롬프트 편집 |
| `config.js` | `GOOGLE_CLIENT_ID`, `RELAY_URL` placeholder (사용자가 실제 값으로 교체) |
| `.nojekyll` | GitHub Pages의 Jekyll 처리 비활성화 |

## 설정 (`config.js`)

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "1234567890-xxxx.apps.googleusercontent.com", // Google OAuth 웹 클라이언트 ID (공개 값)
  RELAY_URL: "https://ai-office-relay.onrender.com",             // Render에 배포한 릴레이 주소
};
```

- `GOOGLE_CLIENT_ID`: Google Cloud Console > API 및 서비스 > 사용자 인증 정보 > OAuth 2.0 클라이언트 ID(웹 애플리케이션).
  - **승인된 JavaScript 원본**에 `https://k23k-bot.github.io`를 추가한다. (로컬 테스트가 필요하면 `http://localhost:8000`도 추가)
  - 리디렉션 URI는 필요 없다(Google Identity Services 버튼 + ID 토큰 콜백 방식).
- `RELAY_URL`: Render의 Web Service 주소. 끝에 `/`를 붙이지 않는다.
- placeholder가 남아 있으면 로그인 화면에 설정 안내가 뜨고 Google 버튼이 숨겨진다.

## Google 로그인 게이트

1. Google Identity Services(GIS) 버튼으로 로그인 → ID 토큰(credential) 수신
2. `POST {RELAY_URL}/api/auth/google`로 검증·세션 토큰 발급 (릴레이 서버의 `ALLOWED_EMAILS`에 있는 이메일만 허용)
3. 세션 토큰은 **`localStorage`에 저장** (최대 30일 유지 — 탭/앱을 닫았다 열어도 로그인 유지, 로그아웃·401 만료 시 삭제). 예전 `sessionStorage`에 남은 세션은 첫 로드 때 1회 `localStorage`로 옮기고 옛 키를 지운다
4. API 호출이 **401**을 받으면 세션을 지우고 자동으로 로그인 화면으로 복귀

## 화면 구성

### 탭 1 · 📋 비서실 지시 (1회 질문)

- 대상 선택: **🎵 메타 뮤즈 / 🥒 피클 AI / ✨ 제미나이 / 🌐 전체 (3명 동시 질문)**
  - 메타 뮤즈 → `source: "web"`, 피클 AI → `source: "pickle"`, 제미나이 → `source: "gemini"` 로 `POST /api/muse-chat/send`(meeting_turns 1)
  - **🌐 전체**: 1회 전송으로 `source: "web"`, `"pickle"`, `"gemini"`를 각각 `meeting_turns: 1`로 병렬 호출한다(백엔드 변경 없음). 일부가 실패(예: 제미나이 API 키 오류·503)해도 성공한 요청은 정상 등록·표시하고, 실패한 대상만 한 줄로 안내한다.
  - 제미나이는 릴레이 서버가 Gemini API로 바로 답해 완료된 항목으로 돌려준다 (`GEMINI_API_KEY` 미설정 시 에러 메시지 표시)
- **25초 폴링**으로 `GET /api/muse-chat/replies`에서 답변을 확인
- 답변이 화면에 뜨면 즉시 `POST /api/muse-chat/ack` 호출 (확인 처리)

### 탭 2 · 💬 에이전트 채팅방

- **28초마다** `GET /api/agent-chat/feed?limit=200` 동기화, 말풍선 대화 표시
- **다중 회의방 (상단 방 선택 바)**
  - `[ 기본 방 ]` `[ 커스텀 방… ]` `[ + 새 방 ]` 가로 스크롤 칩 바(`room-bar`). 레이아웃 넘침 없이 한 줄 스크롤.
  - 기본 방(`general`, 이름 `기본 방`)은 항상 있고 삭제 버튼(`×`)이 없다. 커스텀 방 칩에는 작은 `×` 삭제 버튼이 붙는다.
  - **`+ 새 방`** 클릭 → 방 이름 입력 모달(1~30자, 공백 정리) → `POST /api/rooms` → 성공 시 칩 추가 후 그 방으로 즉시 전환.
  - **`×` 삭제** → 브라우저 `confirm`("‘방이름’ 방과 이 방의 대화를 삭제할까요? 되돌릴 수 없어요.") → `DELETE /api/rooms/{id}` → 방 칩·로컬 캐시의 메시지·annotation 정리 후 `기본 방`으로 복귀(현재 보던 방이었다면). 서버는 그 방의 메시지와 annotation을 함께 삭제한다.
  - 방 전환은 즉시(캐시된 피드를 `room_id`로 골라 표시). 선택한 방은 `localStorage` `aiOffice.currentRoom`에 기억한다.
  - 메시지 전송(`POST /api/muse-chat/send`) 시 현재 방의 `room_id`를 body에 넣는다. 자동 회의의 다음 턴도 서버가 같은 `room_id`를 유지한다.
  - 탭 1(비서실 지시)에서 보낸 1회 질문은 `room_id`를 생략하므로 기본 방(`general`)에 표시된다.
- **구간 하이라이트·태그·메모 (상단 도구 모음 1세트)**
  - 말풍선 하단 버튼은 전부 제거했다. `모아 보기` 바로 아래 `#annot-toolbar`에 **`🖍️ 하이라이트` · `📝 메모` · `↗️ 선택` 딱 1세트**만 두고, 클릭할 때마다 모드를 켜고 끈다(한 번에 하나만 활성, 다시 누르면 해제, `ESC`/`취소`로도 해제).
  - **`🖍️ 하이라이트` 모드**: AI 말풍선 안 텍스트를 블록 선택(`window.getSelection()`)하면 자동 저장하지 않고 작은 확정 바(`#hl-bar`: 선택 문장 미리보기 + 태그 칩 3종 + `적용`/`취소`)를 띄운다(안드로이드 손잡이 조절 중 잘리지 않게 바는 채팅 DOM 밖에 둔다). `적용`을 누르면 선택 구간만 `<mark class="hl-span">`으로 저장하고, 한 말풍선에 여러 구간을 가질 수 있다. 이미 하이라이트된 구간과 겹치면 겹친 부분을 빼고 남은 조각만 저장한다.
  - **`📝 메모` 모드**: 블록 선택 후 메모 입력 바(`#memo-bar`: textarea 최대 500자 + `n / 500` 글자 수 + 태그 칩 3종 유지 + `저장`/`취소`)를 띄운다. `저장`을 누르면 선택 구간 형광펜 + 메모 + 태그를 함께 저장한다.
  - **태그 칩 3종 유지**: `💡 아이디어` / `✅ 할 일` / `⚠️ 확인`을 확정 바·메모 입력창·편집 팝업에서 선택/해제한다(선택한 태그에 따라 형광펜 색도 달라짐).
  - **저장된 형광펜(`<mark>`) 클릭/탭** → 메모 보기·수정·태그 변경·삭제 팝업(`#ann-modal`: `저장` / `취소` / `삭제`). 말풍선 아래 메모 카드(`📝 구간 메모 …`)를 눌러도 같은 팝업이 열린다.
  - 옛 말풍선 전체형(레거시) annotation(offset/quote 없음)은 `is-highlighted` 테두리 + `📝 내 메모` 카드로 그대로 로드·표시되고, 카드/말풍선을 누르면 같은 팝업에서 메모·태그 수정·삭제가 된다.
  - 서버 동기화: `GET /api/annotations`(로그인·채팅방 진입·28초 폴링마다), `PUT /api/annotations/{annotation_id}` `{item_id, start_offset, end_offset, quote, highlighted, tag, memo}`, `DELETE /api/annotations/{annotation_id}`. 모두 비고 `highlighted=false`면 자동 삭제. 새 구간 id는 클라이언트가 `ann-<hex8>`로 만들어 PUT으로 저장한다.
  - **`localStorage` `aiOffice.annotations` 캐시 병합**: annotation id별로 `updated_at` 최신 우선으로 서버와 합치고, 로컬 캐시가 서버보다 새롭거나 서버에 없으면 `POST /api/admin/import-annotations`로 1회 배치 복원한다(Render 재배포·오프라인에서도 화면 유지). PUT/DELETE가 네트워크 오류로 실패해도 낙관적으로 로컬에 남겨 다음 동기화 때 복원한다.
  - 로그아웃·401 시에도 `aiOffice.annotations`는 지우지 않는다(개인 기기 메모로 유지, 서버 동기화가 다시 맞춘다). 피드 캐시(`aiOffice.feedCache`)는 기존대로 로그아웃·401·로컬 세션 만료 시 삭제한다.
- **↗️ 선택 → 새 방으로 복사·이어 토론 (`POST /api/rooms/branch`)**
  - 상단 도구 모음의 `↗️ 선택`(`#mode-select`)을 켜면(하이라이트·메모와 상호 배타) 각 말풍선 머리말에 체크박스(`☐/☑`, `data-select-item`)가 붙고, 대기 중인 말풍선의 줄에도 체크박스가 붙는다(하나의 피드 항목에 붙은 내 말풍선·답변 말풍선은 같은 항목을 함께 선택/해제).
  - **`meeting_id`가 있는 4·6·8턴 회의 묶음**은 첫 말풍선 바로 위에 **`회의 전체 선택 (N턴)`** 버튼(`data-select-meeting`)이 붙어 한 번에 묶음 전체를 체크/해제한다(모두 선택되면 `회의 선택 해제 (N턴)`).
  - 툴바 아래 플로팅 바 `#select-bar`: **`선택한 N개` + `취소` + `새 방으로 복사`**(0개면 비활성). `취소` 또는 `ESC`로 선택 모드를 끈다.
  - **`새 방으로 복사`** → 모달 `#branch-modal`: 새 방 이름 입력(1~30자, 첫 선택 항목 앞부분으로 **추천명 자동 채움** — 예: `이어서: 12월 4주차 블로그 주제…`), 안내 **“원래 방 유지 · 하이라이트·태그·메모 함께 복사”**, `취소` / **`생성 및 이동`**.
  - `생성 및 이동` → `POST /api/rooms/branch` `{ name, item_ids(방 표시 순서), copy_annotations: true }` → 성공 시 응답의 `room`·`items`·`annotations`를 로컬 `rooms`·`aiOffice.feedCache`·`aiOffice.annotations`에 병합하고 **새 방으로 즉시 전환** + 선택 모드 종료 + 안내 토스트(`N개 메시지 · M개 표시 복사됨`, `#chat-toast`). 원래 방·메시지·하이라이트·메모는 그대로라 언제든 돌아갈 수 있다.
  - 새 방의 복사된 말풍선에는 작은 **`복사됨`** 배지(`copied-badge`, `data-copied-badge`)가 붙는다(`copied_from_id`가 있는 항목).
  - 복사한 방(분기 방)에서 새 질문·자동 회의를 보내면 서버가 그 방의 최근 대화(복사된 맥락 포함)를 `room_context`로 붙여 3명이 이어서 토론한다(일반 방·`+ 새 방`은 기존과 동일하게 맥락 없음).
- **🖍️ 모아 보기 필터** (상단 툴바)
  - 토글 버튼 + 개수 배지(`focus-count`): 현재 방에서 구간 형광펜·태그·메모(또는 레거시 annotation)가 달린 AI 말풍선만 표시. 켜진 상태(`aria-pressed=true`)는 툴바에서 강조된다.
  - 모아 보기 중 현재 방에 표시할 말풍선이 없으면 빈 안내 문구를 보여 준다.
- **📋 MD 복사**
  - 현재 보이는 목록(현재 방 + 정리/모아 보기 필터 적용)을 마크다운으로 조합해 `navigator.clipboard.writeText` 시도(성공 시 버튼 `✓ 복사됨`).
  - 실패하거나 클립보드가 없으면 전체 선택 가능한 `textarea` 모달(`md-modal`)을 열어 복사할 수 있게 한다.
  - 마크다운에는 방 제목, 내 질문(`## 🙋 나`), AI 답변(`### 아바타 이름 (회의 n/m) · 시각`), 그리고 구간별 `> 🖍️ **하이라이트** · 태그` + 인용문 `> "선택한 문장"` + 메모 `> 📝 **메모:** …`(레거시는 `🖍️ **하이라이트** · 태그` + 메모)가 포함된다.
- **피드 자동 캐시 (방법 A · 추가 비용 0원, Render 무료 플랜 재배포 대비)**
  - `/api/agent-chat/feed` 응답을 받을 때마다 `localStorage`의 `aiOffice.feedCache`(`FEED_CACHE_KEY`)에 **`id` 기준 중복 제거**로 병합해 저장한다(같은 `id`는 서버 응답 우선, `created_at` 오름차순, 최대 300건).
  - Render 재배포/재시작으로 서버 상태(`/tmp`)가 비워져 피드가 **0건**을 내려줘도, 캐시해 둔 대화가 화면에 그대로 유지된다. 새로고침·재접속 직후에도 캐시가 먼저 그려지고 서버 응답을 받으면 합쳐진다. 서버에 연결하지 못해도 캐시는 보인다.
  - 캐시는 서버 기록이 아니라 이 브라우저에만 있던 표시용 사본이다. **명시적 `로그아웃` 버튼**을 누르면 공용 PC 보안을 위해 `FEED_CACHE_KEY`도 삭제하며, **401 자동 만료·로컬 세션 만료 시에도** 세션과 함께 삭제한다(로그아웃/만료 후에는 화면 다시 그리기로 DOM에서도 비운다).
  - **🧹 정리 / ↩️ 되돌리기**는 기존 그대로 화면 표시만(현재 방의 “마지막 항목 id” 기준으로 잘라 보기만) 정리하며, 캐시·서버 기록·annotation·다른 방은 건드리지 않는다.
- 입력창 위 **`[1회 질문 / 🤝 자동 회의]`** 토글
  - **1회 질문**(기본): 대상 알약 **`🎵 메타 뮤즈 / 🥒 피클 AI / ✨ 제미나이 / 🌐 전체`**(기본 `전체`)로 대상을 고른다.
    - 개별(`메타 뮤즈`·`피클 AI`·`제미나이`): 고른 1명에게만 `meeting_turns: 1`로 `POST /api/muse-chat/send` (`web` / `pickle` / `gemini`)
    - **`🌐 전체`**: `source: "web"`, `"pickle"`, `"gemini"`를 각각 `meeting_turns: 1`로 병렬 호출해 3명이 각자 독립으로 1번씩 답한다. **`✨ 제미나이 제외`** 가 켜져 있으면 `web`, `pickle` 2명에게만 질문한다.
    - 일부가 실패해도 성공한 요청은 피드에 그대로 반영하고 실패한 대상만 한 줄로 안내(`role="alert"`)하며(모두 실패 시에만 입력창 유지), 전송 직후 `feed`를 한 번 즉시 동기화한다.
    - **`✨ 제미나이 제외`** 버튼은 `1회 질문`에서 **`🌐 전체`를 선택했을 때만** 표시된다(개별 대상 선택 시 숨김).
  - 자동 회의: **`4턴 / 6턴 / 8턴`** 알약(기본 4턴, 선택은 `sessionStorage`에 저장) → `meeting_turns`로 전송
  - **`✨ 제미나이 제외`** 알약(고정 라벨, 자동 회의에서는 항상 표시, 기본 꺼짐): 자동 회의에서는 `include_gemini: true`로 `피클 AI → 제미나이 → 메타 뮤즈` 3자 순환 회의 · 버튼을 누르면 켜짐(선택) = `include_gemini: false`로 제외(피클 AI ↔ 메타 뮤즈 교대), 선택은 `sessionStorage`(`aiOffice.excludeGemini`)에 저장
  - 자동 회의는 기본적으로 피클 AI가 첫 턴을 시작하되, 메시지에서 특정 AI를 찍어 부르면(`"뮤즈야 ..."`, `"제미나이 먼저"`, `"젬나이 ..."`, `"피클 ..."`) 그 AI가 1턴을 시작한다(서버가 메시지에서 가장 앞에 나온 이름으로 1턴 발화자를 정하고, 이후 턴은 회의 설정에 따라 순환한다. 제미나이를 먼저 부르면 서버가 1턴을 바로 자동 응답한다).
  - 선택에 따라 안내 문구·placeholder가 바뀐다
- 자동 회의 UI
  - 1턴 머리말(`[자동 회의 n/m] 주제:`)은 떼고 주제 원문만 노란 말풍선으로 표시
  - 2턴 이후 중계문은 노란 말풍선 대신 가운데 한 줄 배지(`🤝 회의의 3/4 · 메타 뮤즈에게 전달 중`)로 표시(펼치기 없음)
  - 메시지마다 `회의의 n/m` 배지, 상태줄에 `다음 답변을 기다려요`
  - 제미나이 응답 실패 시 `⚠️ 오류` 줄과 `다시 시도` 버튼(`POST /api/gemini-chat/retry`)

### 탭 3 · ⚙️ 프롬프트 (3명 공통 답변 규칙 편집)

- 탭을 열 때마다 `GET /api/settings/prompt`로 최신 값을 불러온다
  - 현재 상태 배지: **`기본값 사용 중`** / **`사용자 수정됨`**(사용자 규칙이 저장된 경우 마지막 수정 시각도 표시)
  - 안내 문구: “저장 즉시 제미나이·자동 회의(피클·뮤즈)에 반영됩니다. 서버 재배포/재시작 시엔 기본값으로 돌아가요.”
  - `<textarea>` (최대 1000자, `n / 1000` 글자 수 표시)
- **`저장`**: `POST /api/settings/prompt` `{ prompt }` — 앞뒤 공백 제거 후 저장(1000자 초과 시 422 안내), 빈 값이면 기본값 복원. 성공/오류/초기화 결과를 한 줄 피드백으로 표시
- **`기본값으로 되돌리기`**: `POST /api/settings/prompt` `{ reset: true }` — 기본값 복원 후 입력창·배지 갱신
- API가 401을 반환하면 기존처럼 세션을 지우고 로그인 화면으로 복귀한다
- 저장된 규칙은 릴레이 서버가 제미나이 시스템 지시와 자동 회의 릴레이 문 끝에 바로 적용한다(릴레이 서버 `STATE_PATH`인 `/tmp`에 저장되므로 서버 재배포/재시작 시 기본값으로 돌아감)

### 4인 색 구분

| 참여자 | 위치 | 색 |
| --- | --- | --- |
| 나 | 오른쪽 | 노랑 `#FEE500` |
| 피클 AI | 왼쪽 민트 | `#c7f5e4` |
| 메타 뮤즈 | 왼쪽 연보라 | `#e4dcff` |
| 제미나이 | 왼쪽 하늘색 | `#bfe3ff` |

아바타·이름표·말풍선 색으로 구분한다.

## GitHub Pages 배포

1. 저장소 Settings → Pages → **Source: Deploy from a branch** → Branch `main`, 폴더 `/(root)` → Save
2. 1~2분 뒤 https://k23k-bot.github.io/ai-office-web/ 접속 확인
3. `config.js`의 두 placeholder를 실제 값으로 바꿔 커밋하면 자동 재배포

## 보안 메모

- 프론트엔드에는 공용 키(`RELAY_SHARED_KEY`) 등 비밀값이 절대 들어가지 않는다. 상태 변경 API는 세션 토큰(`Authorization: Bearer`)으로만 호출한다.
- 세션 토큰은 `localStorage`에 보관한다(서버 세션 TTL 최대 30일, 로그아웃·401 시 `localStorage`와 `sessionStorage`의 세션 키 모두 삭제).
- 대화 피드 캐시(`aiOffice.feedCache`, 방법 A · 0원)도 `localStorage`에 둔다. 공용 PC 보안을 위해 **로그아웃 버튼·401 자동 만료·로컬 세션 만료 시** 세션과 함께 삭제한다. 비밀값(세션 토큰·API 키)은 캐시에 넣지 않은 채 피드 항목만 저장한다.
- 하이라이트·태그·메모 캐시(`aiOffice.annotations`)는 `localStorage`에 두며 로그아웃/401로 지우지 않는다(개인 메모 보존·서버 재배포 복구용). 메모에는 비밀번호·인증 코드 같은 비밀값을 적지 않는다.
- 화면의 모든 텍스트는 `textContent`로만 삽입한다(XSS 방지).
