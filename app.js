/* AI 비서실 대시보드 (정적 웹앱)
 * - 비밀값 없음: config.js의 공개 값(GOOGLE_CLIENT_ID, RELAY_URL)만 사용한다.
 * - 세션 토큰은 localStorage에 저장한다. (서버가 발급한 만료시각까지 최대 30일 유지, 로그아웃/401 시 삭제)
 * - 예전 버전이 sessionStorage에 남긴 세션은 첫 로드 때 1회 localStorage로 옮긴다.
 * - API 호출이 401이면 자동 로그아웃 화면으로 복귀한다.
 * - 방법 A(추가 비용 0원): /api/agent-chat/feed 응답을 localStorage(FEED_CACHE_KEY)에 id 기준으로 병합·캐시한다.
 *   서버 재배포로 피드가 비어도 캐시된 대화가 화면에 그대로 유지된다.
 * - 다중 회의방(/api/rooms): 상단 칩 바에서 방 전환·생성·삭제, 메시지는 현재 방의 room_id로 전송한다.
 * - 구간 하이라이트·메모(annotations, /api/annotations): AI 말풍선 안의 선택 구간(span)만 형광펜(<mark>)·태그·메모로 저장한다.
 *   상단 도구 모음의 🖍️ 하이라이트 / 📝 메모 / ↗️ 선택 1세트로 모드를 켜고(토글, 한 번에 하나만), 블록 선택 후 확정 바에서 적용/저장한다.
 *   저장된 형광펜 클릭/탭 → 메모 보기·수정·태그 변경·삭제 팝업. 옛 말풍선 전체(legacy) annotation도 호환한다.
 *   localStorage(ANNOTATIONS_KEY) 캐시와 서버를 updated_at 최신 우선으로 병합하고, 로컬이 새로우면
 *   /api/admin/import-annotations로 서버에 되돌려 복원한다.
 * - ↗️ 선택 → 새 방으로 복사(/api/rooms/branch): 선택 모드에서 말풍선·회의 묶음을 체크하고 새 방으로 복사한 뒤
 *   그 방에서 이어 토론한다(원본 방·메시지·하이라이트·태그·메모는 그대로). 복사된 말풍선에는 `복사됨` 배지를 단다.
 */
(function () {
  "use strict";

  var CONFIG = window.AI_OFFICE_CONFIG || {};
  var GOOGLE_CLIENT_ID = String(CONFIG.GOOGLE_CLIENT_ID || "").trim();
  var RELAY_URL = String(CONFIG.RELAY_URL || "").trim().replace(/\/+$/, "");

  var SESSION_KEY = "aiOffice.session";
  var SESSION_FALLBACK_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 서버가 expires_in을 안 주면 30일로 간주
  var FEED_CACHE_KEY = "aiOffice.feedCache"; // localStorage: 피드 자동 캐시(방법 A · 0원)
  var FEED_CACHE_LIMIT = 300; // 캐시·병합 후 최대 보관 건수(서버 보관 한도 300건과 동일)
  var ANNOTATIONS_KEY = "aiOffice.annotations"; // localStorage: 구간 하이라이트·태그·메모 캐시(서버와 병합)
  var CURRENT_ROOM_KEY = "aiOffice.currentRoom"; // 마지막으로 보던 회의방 id
  var MEMO_MAX_CHARS = 500; // 서버와 동일
  var ANNOTATION_QUOTE_MAX_CHARS = 500; // 서버와 동일
  var ROOM_NAME_MAX_CHARS = 30; // 서버와 동일
  var ANNOTATION_TAGS = [
    { key: "idea", label: "💡 아이디어" },
    { key: "todo", label: "✅ 할 일" },
    { key: "check", label: "⚠️ 확인" },
  ];
  var QUESTIONS_KEY = "aiOffice.officeQuestions";
  var TURNS_KEY = "aiOffice.meetingTurns";
  var INCLUDE_GEMINI_KEY = "aiOffice.includeGemini"; // 예전 토글 시절 키(마이그레이션용)
  var EXCLUDE_GEMINI_KEY = "aiOffice.excludeGemini"; // "1"이면 제미나이 제외(사용자가 버튼을 직접 누른 경우만)

  var OFFICE_POLL_MS = 25000; // 비서실 지시: 25초 폴링
  var CHAT_POLL_MS = 28000; // 에이전트 채팅방: 28초마다 피드 동기화
  var PROMPT_MAX_CHARS = 1000; // 프롬프트 편집 최대 글자 수 (서버와 동일)
  var MEETING_TURN_OPTIONS = [4, 6, 8];
  // 3명 동시 질문(비서실 지시 '🌐 전체', 에이전트 채팅방 '1회 질문'): 1회 전송으로 세 대상에게 동시에 보내는 소스 목록(표시 순서 고정)
  var ALL_AGENT_TARGETS = [
    { target: "muse", source: "web" },
    { target: "pickle", source: "pickle" },
    { target: "gemini", source: "gemini" },
  ];
  var MEETING_HEADER_RE = /^\s*\[자동\s*회의\s*(\d+)\s*\/\s*(\d+)\]\s*(?:주제\s*[:：]\s*)?/;

  var state = {
    session: null,
    tab: "office",
    officeTarget: "muse", // muse | pickle | gemini | all
    promptSettings: null, // { prompt, default_prompt, is_custom, updated_at }
    promptBusy: false, // 불러오기/저장/복원 요청 진행 중
    officeQuestions: [], // [{ id, text, target, source, sentAt, reply, repliedAt, acked }]
    chatMode: "single", // single | meeting
    chatTarget: "all", // 1회 질문 대상: muse | pickle | gemini | all(기본, 병렬 전송)
    meetingTurns: 4,
    includeGemini: true, // 자동 회의에 제미나이 포함(기본 포함) · '제미나이 제외' 버튼을 누르면 false
    feedItems: [],
    rooms: [{ id: "general", name: "기본 방", created_at: null }], // 회의방 목록(기본 방 항상 첫 번째)
    currentRoomId: "general", // 현재 선택된 회의방 id
    roomBusy: false, // 방 생성/삭제 요청 진행 중
    annotations: {}, // annotation_id -> { id, item_id, start_offset, end_offset, quote, highlighted, tag, memo, updated_at }
    annotationSeq: {}, // annotation_id -> number (늦게 도착한 응답이 최신 상태를 덮지 않게)
    annotationsLoaded: false,
    focusOnly: false, // 🖍️ 모아 보기 필터
    annotMode: null, // null | "highlight" | "memo" | "select" (상단 1세트 토글, ESC/취소로도 해제)
    selectIds: [], // ↗️ 선택 모드: 새 방으로 복사할 item_id 목록
    branchBusy: false, // 새 방으로 복사 요청 진행 중
    toastTimer: null, // 채팅방 안내 토스트 타이머
    pendingSelection: null, // { itemId, start, end, quote, text, tag, memo } — 블록 선택 후 확정 대기
    annotHintOverride: "", // 상단 안내 줄에 잠깐 띄우는 메시지(겹침 처리 등)
    memoError: "", // 메모 모드 확정 바 오류
    annModal: null, // { id, tag } — 저장된 형광펜 메모·태그 편집 팝업
    clearedId: null, // 화면 표시만 정리(서버 삭제 아님)
    officeSyncing: false,
    ackPending: {},
    sendingOffice: false,
    sendingChat: false,
    timers: { office: null, chat: null },
  };

  function $(id) {
    return document.getElementById(id);
  }

  function create(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function setText(id, text) {
    var node = $(id);
    if (node) node.textContent = text || "";
  }

  function setBusy(button, busy) {
    if (button) button.disabled = Boolean(busy);
  }

  /* ------------------------------------------------------------ 설정/세션 */

  function looksLikePlaceholder(value) {
    return !value || /YOUR_|YOUR-|REPLACE_/i.test(value);
  }

  function configReady() {
    return !looksLikePlaceholder(GOOGLE_CLIENT_ID) && !looksLikePlaceholder(RELAY_URL);
  }

  function readSessionRaw() {
    var raw = null;
    try {
      raw = localStorage.getItem(SESSION_KEY);
    } catch (err) {
      raw = null;
    }
    if (raw) return raw;
    // 예전 버전은 sessionStorage에 세션을 저장했다. 남아 있으면 1회 localStorage로 옮긴다.
    try {
      var legacy = sessionStorage.getItem(SESSION_KEY);
      if (legacy) {
        raw = legacy;
        try {
          localStorage.setItem(SESSION_KEY, legacy);
          sessionStorage.removeItem(SESSION_KEY);
        } catch (err) {
          /* localStorage에 저장하지 못하면 현재 탭 메모리 세션으로만 동작 */
        }
      }
    } catch (err) {
      /* ignore */
    }
    return raw;
  }

  function loadSession() {
    try {
      var raw = readSessionRaw();
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !parsed.token || !parsed.expiresAt) {
        clearSession();
        clearFeedCache(); // 세션이 깨졌으면 공용 PC 보안을 위해 피드 캐시도 함께 정리
        return null;
      }
      if (Number(parsed.expiresAt) <= Date.now()) {
        clearSession();
        clearFeedCache(); // 로컬에서 만료된 세션도 401 만료와 똑같이 피드 캐시를 정리
        return null;
      }
      return parsed;
    } catch (err) {
      return null;
    }
  }

  function saveSession(session) {
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch (err) {
      /* 저장 실패해도 현재 탭 메모리 세션으로 동작 */
    }
  }

  function clearSession() {
    // localStorage의 세션을 지우고, 예전 버전이 남긴 sessionStorage 키도 함께 지운다.
    try {
      localStorage.removeItem(SESSION_KEY);
    } catch (err) {
      /* ignore */
    }
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch (err) {
      /* ignore */
    }
  }

  /* ------------------------------------------------------------ 피드 자동 캐시 (방법 A · 0원) */

  function sortFeedItems(items) {
    // created_at 오름차순(문자열 ISO-8601 UTC 비교). 값이 같으면 들어온 순서를 유지한다.
    return items.slice().sort(function (a, b) {
      var ac = String((a && a.created_at) || "");
      var bc = String((b && b.created_at) || "");
      if (ac < bc) return -1;
      if (ac > bc) return 1;
      return 0;
    });
  }

  // id 기준 중복 제거 후 병합한다. 같은 id는 나중에 넘긴 쪽(서버 응답)이 이긴다.
  // created_at 오름차순 정렬, 최대 FEED_CACHE_LIMIT건(최신 100건)만 남긴다.
  function mergeFeedItems(baseItems, incomingItems) {
    var indexById = {};
    var merged = [];
    function add(item) {
      if (!item || typeof item.id !== "string" || !item.id) return;
      if (Object.prototype.hasOwnProperty.call(indexById, item.id)) {
        merged[indexById[item.id]] = item;
        return;
      }
      indexById[item.id] = merged.length;
      merged.push(item);
    }
    (baseItems || []).forEach(add);
    (incomingItems || []).forEach(add);
    merged = sortFeedItems(merged);
    if (merged.length > FEED_CACHE_LIMIT) merged = merged.slice(merged.length - FEED_CACHE_LIMIT);
    return merged;
  }

  function loadFeedCache() {
    try {
      var raw = localStorage.getItem(FEED_CACHE_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(parsed)) return [];
      var valid = parsed.filter(function (it) {
        return it && typeof it.id === "string" && it.id;
      });
      return mergeFeedItems([], valid);
    } catch (err) {
      return [];
    }
  }

  function saveFeedCache(items) {
    try {
      localStorage.setItem(FEED_CACHE_KEY, JSON.stringify(items));
    } catch (err) {
      /* 저장 실패(용량 초과·프라이빗 모드)해도 화면 표시는 그대로 동작 */
    }
  }

  function clearFeedCache() {
    // 로그아웃·세션 만료(401·로컬 만료) 시 공용 PC 보안을 위해 캐시된 대화도 함께 지운다.
    // (서버 기록을 지우는 것이 아니라 이 브라우저의 localStorage 캐시만 지운다.)
    try {
      localStorage.removeItem(FEED_CACHE_KEY);
    } catch (err) {
      /* ignore */
    }
    state.feedItems = [];
    state.clearedId = null;
  }

  /* ------------------------------------------------------------ 회의방 · 하이라이트/메모 저장소 */

  function isValidTag(tag) {
    return tag === "idea" || tag === "todo" || tag === "check";
  }

  function trimText(value) {
    return String(value === undefined || value === null ? "" : value).replace(/^\s+|\s+$/g, "");
  }

  function normalizeAnnotation(raw, fallbackId) {
    if (!raw || typeof raw !== "object") return null;
    var id = typeof raw.id === "string" && raw.id ? raw.id : "";
    if (!id && typeof fallbackId === "string" && fallbackId) id = fallbackId;
    if (!id && typeof raw.item_id === "string" && raw.item_id) id = raw.item_id;
    if (!id) return null;
    var itemId = typeof raw.item_id === "string" && raw.item_id ? raw.item_id : id;
    var startOffset = raw.start_offset;
    var endOffset = raw.end_offset;
    startOffset =
      typeof startOffset === "number" && isFinite(startOffset) && startOffset >= 0 ? Math.floor(startOffset) : null;
    endOffset =
      typeof endOffset === "number" && isFinite(endOffset) && endOffset >= 0 ? Math.floor(endOffset) : null;
    if (startOffset === null || endOffset === null || endOffset <= startOffset) {
      startOffset = null;
      endOffset = null;
    }
    var quote = null;
    if (typeof raw.quote === "string") {
      quote = raw.quote;
      if (quote.length > ANNOTATION_QUOTE_MAX_CHARS) quote = quote.slice(0, ANNOTATION_QUOTE_MAX_CHARS);
      if (!trimText(quote)) quote = null;
    }
    var memo = raw.memo === undefined || raw.memo === null ? "" : String(raw.memo);
    if (memo.length > MEMO_MAX_CHARS) memo = memo.slice(0, MEMO_MAX_CHARS);
    memo = trimText(memo);
    var updated = typeof raw.updated_at === "string" && raw.updated_at ? raw.updated_at : "1970-01-01T00:00:00.000Z";
    return {
      id: id,
      item_id: itemId,
      start_offset: startOffset,
      end_offset: endOffset,
      quote: quote,
      highlighted: Boolean(raw.highlighted),
      tag: isValidTag(raw.tag) ? raw.tag : null,
      memo: memo,
      updated_at: updated,
    };
  }

  function isLegacyAnnotation(ann) {
    return Boolean(ann) && ann.start_offset === null && ann.end_offset === null && !ann.quote;
  }

  function annotationIsEmpty(ann) {
    return !ann || (!ann.highlighted && !ann.tag && !trimText(ann.memo || ""));
  }

  function annotationTime(ann) {
    var parsed = ann && ann.updated_at ? Date.parse(ann.updated_at) : NaN;
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function normalizeAnnotationMap(raw) {
    var out = {};
    if (!raw || typeof raw !== "object") return out;
    function add(fallbackId, entry) {
      var ann = normalizeAnnotation(entry, fallbackId);
      if (ann && !annotationIsEmpty(ann)) out[ann.id] = ann;
    }
    if (Array.isArray(raw)) {
      raw.forEach(function (entry) {
        add("", entry);
      });
      return out;
    }
    Object.keys(raw).forEach(function (key) {
      add(key, raw[key]);
    });
    return out;
  }

  // 두 annotation 맵(annotation id 키)을 updated_at 최신 우선으로 병합한다(같으면 incoming 우선).
  function mergeAnnotations(base, incoming) {
    var merged = {};
    Object.keys(base || {}).forEach(function (id) {
      var ann = normalizeAnnotation(base[id], id);
      if (ann && !annotationIsEmpty(ann)) merged[ann.id] = ann;
    });
    Object.keys(incoming || {}).forEach(function (id) {
      var next = normalizeAnnotation(incoming[id], id);
      if (!next || annotationIsEmpty(next)) return;
      var prev = merged[next.id];
      if (!prev || annotationTime(next) >= annotationTime(prev)) merged[next.id] = next;
    });
    return merged;
  }

  function loadAnnotationsCache() {
    try {
      var raw = localStorage.getItem(ANNOTATIONS_KEY);
      if (!raw) return {};
      return normalizeAnnotationMap(JSON.parse(raw));
    } catch (err) {
      return {};
    }
  }

  function saveAnnotationsCache(annotations) {
    try {
      localStorage.setItem(ANNOTATIONS_KEY, JSON.stringify(annotations || {}));
    } catch (err) {
      /* 저장 실패해도 화면 표시는 그대로 동작 */
    }
  }

  function loadCurrentRoomId() {
    try {
      return localStorage.getItem(CURRENT_ROOM_KEY) || "general";
    } catch (err) {
      return "general";
    }
  }

  function saveCurrentRoomId(roomId) {
    try {
      localStorage.setItem(CURRENT_ROOM_KEY, roomId || "general");
    } catch (err) {
      /* ignore */
    }
  }

  function normalizeRooms(list) {
    var out = [];
    var seen = {};
    (list || []).forEach(function (room) {
      if (!room || typeof room.id !== "string" || !room.id || seen[room.id]) return;
      seen[room.id] = true;
      out.push({
        id: room.id,
        name: typeof room.name === "string" && room.name ? room.name : room.id,
        created_at: room.created_at || null,
      });
    });
    var general = [];
    var rest = [];
    out.forEach(function (room) {
      if (room.id === "general") general.push({ id: "general", name: "기본 방", created_at: room.created_at });
      else rest.push(room);
    });
    if (!general.length) general.push({ id: "general", name: "기본 방", created_at: null });
    return general.concat(rest);
  }

  function saveOfficeQuestions() {
    try {
      var plain = state.officeQuestions.map(function (q) {
        return {
          id: q.id,
          text: q.text,
          target: q.target,
          source: q.source,
          sentAt: q.sentAt,
          reply: q.reply || null,
          repliedAt: q.repliedAt || null,
          acked: Boolean(q.acked),
        };
      });
      sessionStorage.setItem(QUESTIONS_KEY, JSON.stringify(plain));
    } catch (err) {
      /* ignore */
    }
  }

  function loadOfficeQuestions() {
    try {
      var raw = sessionStorage.getItem(QUESTIONS_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) {
        state.officeQuestions = parsed.filter(function (q) {
          return q && typeof q.id === "string";
        });
      }
    } catch (err) {
      state.officeQuestions = [];
    }
  }

  function loadMeetingTurns() {
    var turns = 0;
    try {
      turns = Number(sessionStorage.getItem(TURNS_KEY));
    } catch (err) {
      turns = 0;
    }
    state.meetingTurns = MEETING_TURN_OPTIONS.indexOf(turns) >= 0 ? turns : 4;
    // 자동 회의 기본값은 '제미나이 포함'. 사용자가 '제미나이 제외' 버튼을 눌러 저장한 경우에만 제외한다.
    try {
      state.includeGemini = sessionStorage.getItem(EXCLUDE_GEMINI_KEY) !== "1";
      if (sessionStorage.getItem(EXCLUDE_GEMINI_KEY) === null) {
        // 예전 토글 시절에 저장된 '포함' 값("1")이 있으면 새 저장소로 옮긴다. (제외 "0"은 예전 기본값일 수 있어 무시)
        if (sessionStorage.getItem(INCLUDE_GEMINI_KEY) === "1") {
          sessionStorage.setItem(EXCLUDE_GEMINI_KEY, "0");
        }
        sessionStorage.removeItem(INCLUDE_GEMINI_KEY);
      }
    } catch (err) {
      state.includeGemini = true;
    }
  }

  function saveMeetingTurns() {
    try {
      sessionStorage.setItem(TURNS_KEY, String(state.meetingTurns));
    } catch (err) {
      /* ignore */
    }
  }

  function saveIncludeGemini() {
    try {
      sessionStorage.setItem(EXCLUDE_GEMINI_KEY, state.includeGemini ? "0" : "1");
      sessionStorage.removeItem(INCLUDE_GEMINI_KEY);
    } catch (err) {
      /* ignore */
    }
  }

  /* ------------------------------------------------------------ API */

  function ApiError(message, status) {
    this.name = "ApiError";
    this.message = message || "요청이 실패했어요.";
    this.status = status || 0;
  }
  ApiError.prototype = Object.create(Error.prototype);

  async function api(path, options) {
    var opts = options || {};
    var auth = opts.auth !== false;
    var headers = { Accept: "application/json" };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    var token = state.session && state.session.token;
    if (auth && token) headers.Authorization = "Bearer " + token;

    var response;
    try {
      response = await fetch(RELAY_URL + path, {
        method: opts.method || "GET",
        headers: headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        cache: "no-store",
      });
    } catch (err) {
      throw new ApiError("서버에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.", 0);
    }

    var text = "";
    try {
      text = await response.text();
    } catch (err) {
      text = "";
    }
    var data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (err) {
        data = null;
      }
    }

    if (response.status === 401 && auth) {
      handleUnauthorized();
      throw new ApiError("로그인이 만료됐어요. 다시 로그인해 주세요.", 401);
    }
    if (!response.ok) {
      var detail = data && (data.detail || data.message);
      if (typeof detail !== "string") detail = "요청이 실패했어요 (" + response.status + ")";
      throw new ApiError(detail, response.status);
    }
    return data;
  }

  /* ------------------------------------------------------------ 화면 전환/로그인 */

  function setLoginStatus(message, kind) {
    var node = $("login-status");
    node.textContent = message || "";
    node.className = "login-status" + (kind ? " " + kind : "");
  }

  function showLogin(message) {
    stopTimers();
    state.session = null;
    $("app-view").hidden = true;
    $("login-view").hidden = false;
    setLoginStatus(message || "", message ? "info" : "");
  }

  function handleUnauthorized() {
    clearSession();
    // 401 자동 만료 시에도 명시적 로그아웃과 똑같이 피드 캐시를 함께 정리한다(공용 PC 보안).
    clearFeedCache();
    state.session = null;
    state.promptSettings = null;
    state.promptBusy = false;
    state.annotMode = null;
    clearPendingAnnotState();
    stopTimers();
    $("app-view").hidden = true;
    $("login-view").hidden = false;
    renderChat(); // 지운 캐시가 화면(DOM)에 남지 않게 비운다
    setLoginStatus("로그인이 만료됐어요. 다시 로그인해 주세요.", "error");
    try {
      if (window.google && google.accounts && google.accounts.id) google.accounts.id.disableAutoSelect();
    } catch (err) {
      /* ignore */
    }
  }

  function enterApp(session) {
    state.session = session;
    $("login-view").hidden = true;
    $("app-view").hidden = false;
    $("user-email").textContent = session.email || "";
    $("user-email").title = session.email || "";
    state.clearedId = null;
    updateClearButton();
    updateComposerUI();
    updateOfficePlaceholder();
    renderRoomBar();
    renderOfficeList();
    renderChat();
    updateAnnotToolbar();
    updateAnnotBars();
    updatePromptCount();
    updatePromptButtons();
    startTimers();
    loadRooms();
    loadFeed();
    loadAnnotations();
    syncOfficeReplies();
    if (state.tab === "prompt") loadPromptSettings();
  }

  function showSetupNotice() {
    $("google-signin-button").hidden = true;
    var box = $("setup-notice");
    box.hidden = false;
    box.textContent =
      "설정이 필요해요: config.js의 GOOGLE_CLIENT_ID와 RELAY_URL을 실제 값으로 바꾼 뒤 새로고침해 주세요. " +
      "(이 공개 저장소의 config.js에는 비밀값을 넣지 않아요.)";
    setLoginStatus("아직 릴레이 서버 주소와 Google 클라이언트 ID가 설정되지 않았어요.", "info");
  }

  function initGoogle() {
    if (!configReady()) {
      showSetupNotice();
      return;
    }
    var attempts = 0;
    var tryRender = function () {
      if (!(window.google && google.accounts && google.accounts.id)) return false;
      google.accounts.id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        callback: handleGoogleCredential,
        auto_select: false,
        cancel_on_tap_outside: true,
      });
      google.accounts.id.renderButton($("google-signin-button"), {
        theme: "outline",
        size: "large",
        shape: "pill",
        text: "signin_with",
        locale: "ko",
      });
      return true;
    };
    if (tryRender()) return;
    var timer = setInterval(function () {
      attempts += 1;
      if (tryRender()) {
        clearInterval(timer);
        return;
      }
      if (attempts >= 75) {
        clearInterval(timer);
        $("google-signin-button").hidden = true;
        setLoginStatus("Google 로그인 스크립트를 불러오지 못했어요. 네트워크를 확인한 뒤 새로고침해 주세요.", "error");
      }
    }, 200);
  }

  async function handleGoogleCredential(credentialResponse) {
    var idToken = credentialResponse && credentialResponse.credential;
    if (!idToken) {
      setLoginStatus("Google 로그인 응답을 받지 못했어요.", "error");
      return;
    }
    setLoginStatus("Google 계정을 확인하는 중…", "info");
    try {
      var data = await api("/api/auth/google", { method: "POST", body: { id_token: idToken }, auth: false });
      var expiresAt = data.expires_at ? Date.parse(data.expires_at) : NaN;
      if (!Number.isFinite(expiresAt)) expiresAt = Date.now() + (Number(data.expires_in) || SESSION_FALLBACK_TTL_MS / 1000) * 1000;
      var session = { token: data.session_token, email: data.email || "", expiresAt: expiresAt };
      saveSession(session);
      setLoginStatus("", "");
      enterApp(session);
    } catch (err) {
      if (err.status === 403) {
        setLoginStatus("이 Google 계정은 허용 목록(ALLOWED_EMAILS)에 없어요.", "error");
      } else if (err.status === 401) {
        setLoginStatus("Google 로그인을 확인하지 못했어요. 다시 시도해 주세요.", "error");
      } else {
        setLoginStatus(err.message || "로그인에 실패했어요.", "error");
      }
    }
  }

  function logout(message) {
    clearSession();
    // 명시적 로그아웃: 공용 PC 보안을 위해 캐시된 피드(localStorage)도 함께 삭제한다.
    clearFeedCache();
    state.session = null;
    state.promptSettings = null;
    state.promptBusy = false;
    state.annotMode = null;
    clearPendingAnnotState();
    stopTimers();
    $("app-view").hidden = true;
    $("login-view").hidden = false;
    renderChat(); // 지운 캐시가 화면(DOM)에 남지 않게 비운다
    setLoginStatus(message || "", message ? "info" : "");
    try {
      if (window.google && google.accounts && google.accounts.id) google.accounts.id.disableAutoSelect();
    } catch (err) {
      /* ignore */
    }
  }

  /* ------------------------------------------------------------ 탭/컨트롤 */

  function switchTab(tab) {
    state.tab = tab === "chat" || tab === "prompt" ? tab : "office";
    var tabs = document.querySelectorAll(".tab");
    for (var i = 0; i < tabs.length; i += 1) {
      var active = tabs[i].getAttribute("data-tab") === state.tab;
      tabs[i].classList.toggle("is-active", active);
      tabs[i].setAttribute("aria-selected", active ? "true" : "false");
    }
    $("panel-office").hidden = state.tab !== "office";
    $("panel-chat").hidden = state.tab !== "chat";
    $("panel-prompt").hidden = state.tab !== "prompt";
    if (state.tab !== "chat" && state.pendingSelection) {
      state.pendingSelection = null;
      updateAnnotBars();
    }
    if (state.tab === "chat") {
      renderRoomBar();
      renderChat();
      loadFeed();
      loadAnnotations();
    } else if (state.tab === "prompt") {
      // 프롬프트 탭을 열 때마다 최신 값으로 다시 불러온다
      loadPromptSettings();
    } else {
      syncOfficeReplies();
    }
  }

  function markPressed(container, activeButton, activeClass) {
    if (!container) return;
    var buttons = container.querySelectorAll("button");
    for (var i = 0; i < buttons.length; i += 1) {
      var isActive = buttons[i] === activeButton;
      buttons[i].setAttribute("aria-pressed", isActive ? "true" : "false");
      if (activeClass) buttons[i].classList.toggle(activeClass, isActive);
    }
  }

  function selectByData(containerId, attribute, value) {
    var container = $(containerId);
    if (!container) return null;
    return container.querySelector('button[data-' + attribute + '="' + value + '"]');
  }

  function updateOfficePlaceholder() {
    var input = $("office-input");
    if (state.officeTarget === "pickle") {
      input.placeholder = "피클 AI에게 물어볼 내용을 적어 주세요";
    } else if (state.officeTarget === "gemini") {
      input.placeholder = "제미나이에게 물어볼 내용을 적어 주세요";
    } else if (state.officeTarget === "all") {
      input.placeholder = "메타 뮤즈·피클 AI·제미나이에게 동시에 물어볼 내용을 적어 주세요";
    } else {
      input.placeholder = "메타 뮤즈에게 물어볼 내용을 적어 주세요";
    }
  }

  function updateComposerUI() {
    var meeting = state.chatMode === "meeting";
    var turns = state.meetingTurns;
    $("meeting-turns").hidden = !meeting; // 4/6/8턴 알약은 자동 회의일 때만 표시
    $("chat-target").hidden = meeting; // 1회 질문 대상 알약은 1회 질문일 때만 표시
    // '제미나이 제외'는 자동 회의에서는 항상, 1회 질문에서는 '🌐 전체'가 선택됐을 때만 표시
    $("gemini-toggle").hidden = !(meeting || state.chatTarget === "all");
    markPressed($("chat-mode"), selectByData("chat-mode", "mode", state.chatMode), "is-active");
    markPressed($("meeting-turns"), selectByData("meeting-turns", "turns", String(turns)), null);
    markPressed($("chat-target"), selectByData("chat-target", "target", state.chatTarget), null);
    var geminiButton = $("exclude-gemini");
    if (geminiButton) {
      // 버튼은 '제미나이 제외' 고정 라벨. 눌린 상태(aria-pressed=true) = 제미나이 제외.
      geminiButton.setAttribute("aria-pressed", state.includeGemini ? "false" : "true");
      if (meeting) {
        geminiButton.title = state.includeGemini
          ? "누르면 자동 회의에서 제미나이를 제외해요"
          : "다시 누르면 자동 회의에 제미나이를 포함해요";
      } else {
        geminiButton.title = state.includeGemini
          ? "누르면 1회 질문에서 제미나이를 제외해요 (2명에게 질문)"
          : "다시 누르면 1회 질문에 제미나이를 포함해요 (3명에게 질문)";
      }
    }
    markPressed($("office-target"), selectByData("office-target", "target", state.officeTarget), null);

    var input = $("chat-input");
    if (meeting) {
      if (state.includeGemini) {
        $("composer-guide").textContent =
          "🤝 자동 회의 · 피클 AI → 제미나이 → 메타 뮤즈 순환 · 총 " + turns + "턴";
        input.placeholder = "회의 주제를 적어 주세요 (" + turns + "턴 · 제미나이 포함)";
      } else {
        $("composer-guide").textContent =
          "🤝 자동 회의 · 피클 AI가 먼저 답하고 메타 뮤즈에게 넘겨요 · 제미나이 제외 · 총 " + turns + "턴";
        input.placeholder = "회의 주제를 적어 주세요 (" + turns + "턴 자동 회의)";
      }
    } else if (state.chatTarget === "pickle") {
      $("composer-guide").textContent = "🥒 피클 AI에게 1회 질문을 보내요 · 답변은 28초마다 동기화돼요";
      input.placeholder = "피클 AI에게 질문을 적어 주세요";
    } else if (state.chatTarget === "gemini") {
      $("composer-guide").textContent = "✨ 제미나이에게 1회 질문을 보내요 · 답변은 바로 돌아와요";
      input.placeholder = "제미나이에게 질문을 적어 주세요";
    } else if (state.chatTarget === "muse") {
      $("composer-guide").textContent = "🎵 메타 뮤즈에게 1회 질문을 보내요 · 답변은 28초마다 동기화돼요";
      input.placeholder = "메타 뮤즈에게 질문을 적어 주세요";
    } else if (state.includeGemini) {
      $("composer-guide").textContent =
        "🥒 피클 AI · 🎵 메타 뮤즈 · ✨ 제미나이 3명에게 각각 1회 질문해요 · 답변은 28초마다 동기화돼요";
      input.placeholder = "3명에게 각각 1회 질문할 내용을 적어 주세요 (제미나이 제외 시 2명)";
    } else {
      $("composer-guide").textContent =
        "🥒 피클 AI · 🎵 메타 뮤즈 2명에게 각각 1회 질문해요 · 제미나이 제외 · 답변은 28초마다 동기화돼요";
      input.placeholder = "2명(메타 뮤즈·피클 AI)에게 각각 1회 질문할 내용을 적어 주세요 (제미나이 제외)";
    }
  }

  /* ------------------------------------------------------------ 공용 표시 헬퍼 */

  function formatTime(iso) {
    if (!iso) return "";
    var date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    try {
      return date.toLocaleTimeString("ko-KR", { hour: "numeric", minute: "2-digit" });
    } catch (err) {
      return "";
    }
  }

  function agentFor(source) {
    if (source === "pickle") return { key: "pickle", name: "피클 AI", avatar: "🥒" };
    if (source === "gemini") return { key: "gemini", name: "제미나이", avatar: "✨" };
    return { key: "muse", name: "메타 뮤즈", avatar: "🎵" };
  }

  function sourceForTarget(target) {
    if (target === "pickle") return "pickle";
    if (target === "gemini") return "gemini";
    return "web"; // 메타 뮤즈
  }

  function stripMeetingHeader(text) {
    return String(text || "").replace(MEETING_HEADER_RE, "").trim();
  }

  function turnBadge(item) {
    return "회의의 " + item.turn_index + "/" + item.max_turns;
  }

  /* ------------------------------------------------------------ 탭 1: 비서실 지시 */

  function officeQuestionFromItem(text, target, source, item) {
    var immediateReply = item && item.status === "done" && item.reply ? item.reply : null;
    return {
      id: item.id,
      text: text,
      target: target,
      source: source,
      sentAt: item.created_at,
      reply: immediateReply,
      repliedAt: immediateReply ? item.replied_at || null : null,
      acked: false,
    };
  }

  // 동시 질문(비서실 지시 '🌐 전체', 에이전트 채팅방 '1회 질문')의 부분 실패 한 줄 안내.
  function formatBatchFailure(total, failures, successCount) {
    var parts = failures.map(function (f) {
      var agent = agentFor(f.entry.source);
      var detail = f.error && f.error.message ? f.error.message : "전송에 실패했어요.";
      return agent.avatar + " " + agent.name + " — " + detail;
    });
    if (total === 1) {
      // 1회 질문의 개별 대상 1명에게 보낸 경우: 실패한 그 대상만 한 줄로 안내
      return "⚠️ " + parts.join(" / ");
    }
    var head = successCount > 0
      ? "⚠️ " + total + "명 중 " + successCount + "명만 접수됐어요 · 실패: "
      : "⚠️ " + total + "명 모두 실패했어요 · ";
    return head + parts.join(" / ");
  }

  // '🌐 전체 (3명 동시 질문)': source "web", "pickle", "gemini"를 병렬 호출하고,
  // 일부가 실패해도 성공한 응답은 바로 등록·표시하며 실패한 대상만 한 줄로 안내한다.
  async function sendOfficeQuestionToAll(text, input) {
    var previous = state.officeQuestions.slice();
    var batch = []; // [{ order, question }] — 성공한 것만, 도착 순서와 무관하게 표시 순서 고정
    var failures = [];
    var unauthorized = false;

    function rebuild() {
      var ordered = batch.slice().sort(function (a, b) { return a.order - b.order; }).map(function (b) { return b.question; });
      state.officeQuestions = ordered.concat(previous);
      saveOfficeQuestions();
      renderOfficeList();
    }

    var tasks = ALL_AGENT_TARGETS.map(function (entry, index) {
      var body = { message: text, source: entry.source, meeting_turns: 1 };
      return api("/api/muse-chat/send", { method: "POST", body: body })
        .then(function (item) {
          if (!item || !item.id) throw new ApiError("응답 형식이 올바르지 않아요.", 0);
          batch.push({ order: index, question: officeQuestionFromItem(text, entry.target, entry.source, item) });
          rebuild();
          return true;
        })
        .catch(function (err) {
          if (err && err.status === 401) unauthorized = true;
          failures.push({ order: index, entry: entry, error: err || new ApiError("전송에 실패했어요.", 0) });
          return false;
        });
    });

    await Promise.all(tasks);

    if (batch.length) {
      input.value = "";
      syncOfficeReplies(); // 완료된 답변(제미나이 등)이 있으면 즉시 /api/muse-chat/ack 호출
    }
    if (failures.length && !unauthorized) {
      // 401은 api()가 로그인 화면으로 전환하므로 그 경우엔 문구를 덮지 않는다.
      failures.sort(function (a, b) { return a.order - b.order; });
      setText("office-error", formatBatchFailure(ALL_AGENT_TARGETS.length, failures, batch.length));
    }
  }

  async function sendOfficeQuestion() {
    if (state.sendingOffice) return;
    var input = $("office-input");
    var text = input.value.trim();
    if (!text) {
      setText("office-error", "질문 내용을 적어 주세요.");
      input.focus();
      return;
    }
    var target = state.officeTarget;
    var source = sourceForTarget(target);
    state.sendingOffice = true;
    setBusy($("office-send"), true);
    setText("office-error", "");
    try {
      if (target === "all") {
        await sendOfficeQuestionToAll(text, input);
        return;
      }
      var item = await api("/api/muse-chat/send", {
        method: "POST",
        body: { message: text, source: source, meeting_turns: 1 },
      });
      input.value = "";
      state.officeQuestions.unshift(officeQuestionFromItem(text, target, source, item));
      saveOfficeQuestions();
      renderOfficeList(); // 제미나이 답변처럼 바로 완료된 경우 즉시 표시
      syncOfficeReplies(); // 완료된 답변이면 이 안에서 즉시 /api/muse-chat/ack 호출
    } catch (err) {
      if (err.status !== 401) setText("office-error", err.message);
    } finally {
      state.sendingOffice = false;
      setBusy($("office-send"), false);
    }
  }

  function hasOfficeWork() {
    for (var i = 0; i < state.officeQuestions.length; i += 1) {
      var q = state.officeQuestions[i];
      if (!q.reply || !q.acked) return true;
    }
    return false;
  }

  async function syncOfficeReplies() {
    if (!state.session || state.officeSyncing || !hasOfficeWork()) return;
    state.officeSyncing = true;
    try {
      var data = await api("/api/muse-chat/replies?limit=100");
      var items = data && Array.isArray(data.items) ? data.items : [];
      var map = {};
      for (var i = 0; i < items.length; i += 1) map[items[i].id] = items[i];

      var changed = false;
      for (var j = 0; j < state.officeQuestions.length; j += 1) {
        var q = state.officeQuestions[j];
        var item = map[q.id];
        if (!item || item.status !== "done" || !item.reply) continue;
        if (q.reply !== item.reply) {
          q.reply = item.reply;
          q.repliedAt = item.replied_at || null;
          changed = true;
        }
        if (item.acked && !q.acked) {
          q.acked = true;
          changed = true;
        }
      }
      if (changed) {
        saveOfficeQuestions();
        renderOfficeList(); // 답변을 화면에 먼저 띄운다
      }

      // 답변이 화면에 뜨면 즉시 /api/muse-chat/ack 호출
      for (var k = 0; k < state.officeQuestions.length; k += 1) {
        var question = state.officeQuestions[k];
        var replyItem = map[question.id];
        if (!replyItem || replyItem.status !== "done" || !replyItem.reply) continue;
        if (replyItem.acked || question.acked || state.ackPending[question.id]) continue;
        ackQuestion(question);
      }
    } catch (err) {
      if (err.status !== 401) setText("office-error", err.message);
    } finally {
      state.officeSyncing = false;
    }
  }

  async function ackQuestion(question) {
    state.ackPending[question.id] = true;
    try {
      await api("/api/muse-chat/ack", { method: "POST", body: { id: question.id } });
      question.acked = true;
      saveOfficeQuestions();
      renderOfficeList();
    } catch (err) {
      /* 401은 api()가 로그아웃 처리. 그 밖의 오류는 다음 폴링에서 다시 시도 */
    } finally {
      delete state.ackPending[question.id];
      renderOfficeList();
    }
  }

  function renderOfficeList() {
    var list = $("office-list");
    list.textContent = "";
    var questions = state.officeQuestions;
    $("office-empty").hidden = questions.length > 0;

    for (var i = 0; i < questions.length; i += 1) {
      var q = questions[i];
      var agent = agentFor(sourceForTarget(q.target));
      var card = create("article", "office-card");

      var head = create("div", "office-q-head");
      head.append(create("span", "target-chip target-chip--" + agent.key, agent.avatar + " " + agent.name));
      head.append(create("time", "msg-time", formatTime(q.sentAt)));
      card.append(head);

      card.append(create("p", "office-q-text", q.text));

      if (q.reply) {
        card.append(create("div", "bubble bubble--" + agent.key + " office-answer", q.reply));
        var parts = [];
        if (q.repliedAt) parts.push(formatTime(q.repliedAt));
        if (q.acked) parts.push("✓ 확인 처리됨");
        else if (state.ackPending[q.id]) parts.push("확인 처리 중…");
        else parts.push("확인 처리 대기");
        card.append(create("p", "answer-meta", parts.join(" · ")));
      } else {
        card.append(create("p", "pending-line", "⏳ 답변을 기다리고 있어요 · 25초마다 확인"));
      }
      list.append(card);
    }
  }

  /* ------------------------------------------------------------ 탭 2: 에이전트 채팅방 */

  async function loadFeed() {
    if (!state.session) return;
    try {
      var data = await api("/api/agent-chat/feed?limit=200");
      var serverItems = data && Array.isArray(data.items) ? data.items : [];
      // 방법 A(0원): 서버 피드가 Render 재배포 등으로 비어 있거나 일시적으로 0건을 내려줘도
      // localStorage 캐시(및 이미 표시 중인 대화)와 id 기준으로 병합해 캐시된 대화를 그대로 유지한다.
      // 같은 id는 서버 응답이 우선(답변 도착·상태 갱신 반영), created_at 오름차순·최대 300건.
      state.feedItems = mergeFeedItems(state.feedItems, serverItems);
      saveFeedCache(state.feedItems);
      renderChat();
    } catch (err) {
      if (err.status !== 401) {
        // 서버에 연결하지 못해도 캐시된 대화는 그대로 보여 준다.
        if (!state.feedItems.length) {
          state.feedItems = loadFeedCache();
          renderChat();
        }
        $("chat-status").textContent = "⚠️ 피드를 불러오지 못했어요: " + err.message;
      }
    }
  }

  /* ------------------------------------------------------------ 다중 회의방 */

  async function loadRooms() {
    if (!state.session) return;
    try {
      var beforeRooms = JSON.stringify(state.rooms);
      var beforeRoom = state.currentRoomId;
      var data = await api("/api/rooms");
      state.rooms = normalizeRooms(data && data.rooms);
      if (!state.rooms.some(function (room) { return room.id === state.currentRoomId; })) {
        state.currentRoomId = "general";
        saveCurrentRoomId("general");
      }
      renderRoomBar();
      if (JSON.stringify(state.rooms) !== beforeRooms || state.currentRoomId !== beforeRoom) renderChat();
    } catch (err) {
      if (err.status !== 401) {
        // 서버에 연결하지 못해도 기본 방은 보여 준다.
        if (!state.rooms.some(function (room) { return room.id === state.currentRoomId; })) {
          state.currentRoomId = "general";
        }
        renderRoomBar();
      }
    }
  }

  function renderRoomBar() {
    var bar = $("room-bar");
    if (!bar) return;
    bar.textContent = "";
    var activeSelect = null;
    state.rooms.forEach(function (room) {
      var active = room.id === state.currentRoomId;
      var item = create("div", "room-item" + (active ? " is-active" : ""));
      var select = create("button", "room-chip", room.name);
      select.type = "button";
      select.setAttribute("role", "tab");
      select.setAttribute("aria-selected", active ? "true" : "false");
      select.setAttribute("data-room-id", room.id);
      select.title = room.name;
      select.addEventListener("click", function () {
        selectRoom(room.id);
      });
      item.append(select);
      if (active) activeSelect = select;
      if (room.id !== "general") {
        var remove = create("button", "room-del", "×");
        remove.type = "button";
        remove.setAttribute("data-room-delete", room.id);
        remove.setAttribute("aria-label", room.name + " 방 삭제");
        remove.title = "방 삭제";
        remove.addEventListener("click", function (event) {
          if (event && event.stopPropagation) event.stopPropagation();
          requestDeleteRoom(room);
        });
        item.append(remove);
      }
      bar.append(item);
    });
    var add = create("button", "room-add", "+ 새 방");
    add.type = "button";
    add.setAttribute("data-room-add", "1");
    add.addEventListener("click", openRoomModal);
    bar.append(add);
    // 가로 스크롤 바에서 지금 선택한 방 칩이 보이게 한다(하네스 DOM은 scrollIntoView 없음).
    if (activeSelect && typeof activeSelect.scrollIntoView === "function") {
      try {
        activeSelect.scrollIntoView({ block: "nearest", inline: "nearest" });
      } catch (err) {
        /* ignore */
      }
    }
  }

  function selectRoom(roomId) {
    var exists = state.rooms.some(function (room) { return room.id === roomId; });
    var target = exists ? roomId : "general";
    if (state.currentRoomId === target) {
      renderRoomBar();
      return;
    }
    state.currentRoomId = target;
    state.clearedId = null;
    clearPendingAnnotState();
    saveCurrentRoomId(target);
    setText("room-error", "");
    updateClearButton();
    renderRoomBar();
    renderChat();
  }

  function openRoomModal() {
    var modal = $("room-modal");
    if (!modal) return;
    modal.hidden = false;
    setText("room-modal-error", "");
    var input = $("room-name-input");
    if (input) {
      input.value = "";
      try { input.focus(); } catch (err) { /* ignore */ }
    }
  }

  function closeRoomModal() {
    var modal = $("room-modal");
    if (modal) modal.hidden = true;
    setText("room-modal-error", "");
  }

  async function createRoomFromModal() {
    if (state.roomBusy) return;
    var input = $("room-name-input");
    var name = String(input && input.value !== undefined ? input.value : "")
      .replace(/\s+/g, " ")
      .replace(/^\s+|\s+$/g, "");
    if (!name) {
      setText("room-modal-error", "방 이름을 입력해 주세요.");
      return;
    }
    if (name.length > ROOM_NAME_MAX_CHARS) {
      setText("room-modal-error", "방 이름은 " + ROOM_NAME_MAX_CHARS + "자 이하로 입력해 주세요.");
      return;
    }
    state.roomBusy = true;
    setBusy($("room-create"), true);
    setText("room-modal-error", "");
    try {
      var data = await api("/api/rooms", { method: "POST", body: { name: name } });
      var room = data && data.room;
      if (!room || typeof room.id !== "string") throw new ApiError("방을 만들지 못했어요.", 0);
      if (!state.rooms.some(function (r) { return r.id === room.id; })) state.rooms.push(room);
      state.rooms = normalizeRooms(state.rooms);
      closeRoomModal();
      state.currentRoomId = ""; // 새 방으로 강제 전환
      selectRoom(room.id);
    } catch (err) {
      if (err && err.status === 401) {
        closeRoomModal();
        return;
      }
      setText("room-modal-error", (err && err.message) || "방을 만들지 못했어요.");
    } finally {
      state.roomBusy = false;
      setBusy($("room-create"), false);
    }
  }

  function requestDeleteRoom(room) {
    if (!room || room.id === "general" || state.roomBusy) return;
    var message = "‘" + room.name + "’ 방과 이 방의 대화를 삭제할까요? 되돌릴 수 없어요.";
    var confirmed = false;
    try {
      if (typeof window.confirm === "function") confirmed = Boolean(window.confirm(message));
    } catch (err) {
      confirmed = false;
    }
    if (!confirmed) return;
    deleteRoom(room.id);
  }

  async function deleteRoom(roomId) {
    state.roomBusy = true;
    setText("room-error", "");
    try {
      try {
        await api("/api/rooms/" + encodeURIComponent(roomId), { method: "DELETE" });
      } catch (err) {
        if (err && err.status === 401) return;
        if (!err || err.status !== 404) throw err;
      }
      removeRoomLocally(roomId);
    } catch (err) {
      setText("room-error", (err && err.message) || "방을 삭제하지 못했어요.");
    } finally {
      state.roomBusy = false;
    }
  }

  function removeRoomLocally(roomId) {
    // 서버에서 지워진 방의 메시지·annotation을 로컬 캐시에서도 정리한다.
    var remaining = [];
    var removedIds = {};
    state.feedItems.forEach(function (item) {
      var itemRoom = item.room_id || "general";
      if (itemRoom === roomId) {
        removedIds[item.id] = true;
      } else {
        remaining.push(item);
      }
    });
    Object.keys(state.annotations || {}).forEach(function (annId) {
      var ann = state.annotations[annId];
      if (ann && removedIds[ann.item_id]) {
        delete state.annotations[annId];
        delete state.annotationSeq[annId];
      }
    });
    if (state.pendingSelection && removedIds[state.pendingSelection.itemId]) state.pendingSelection = null;
    if (state.annModal && !state.annotations[state.annModal.id]) state.annModal = null;
    state.feedItems = remaining;
    saveFeedCache(remaining);
    saveAnnotationsCache(state.annotations);
    state.rooms = state.rooms.filter(function (room) { return room.id !== roomId; });
    if (state.currentRoomId === roomId) {
      state.currentRoomId = "";
      selectRoom("general");
    } else {
      renderRoomBar();
      renderChat();
    }
  }

  /* ------------------------------------------------------------ 구간 하이라이트·태그·메모 */

  function findFeedItem(itemId) {
    for (var i = 0; i < state.feedItems.length; i += 1) {
      if (state.feedItems[i].id === itemId) return state.feedItems[i];
    }
    return null;
  }

  function sortAnnotations(list) {
    return list.slice().sort(function (a, b) {
      var as = a.start_offset;
      var bs = b.start_offset;
      if (as === null && bs === null) return a.id < b.id ? -1 : 1;
      if (as === null) return -1;
      if (bs === null) return 1;
      if (as !== bs) return as - bs;
      return (a.end_offset || 0) - (b.end_offset || 0);
    });
  }

  function annotationsForItem(itemId) {
    var list = [];
    Object.keys(state.annotations || {}).forEach(function (id) {
      var ann = state.annotations[id];
      if (ann && ann.item_id === itemId && !annotationIsEmpty(ann)) list.push(ann);
    });
    return sortAnnotations(list);
  }

  function groupAnnotationsByItem() {
    var map = {};
    Object.keys(state.annotations || {}).forEach(function (id) {
      var ann = normalizeAnnotation(state.annotations[id], id);
      if (!ann || annotationIsEmpty(ann)) return;
      if (!map[ann.item_id]) map[ann.item_id] = [];
      map[ann.item_id].push(ann);
    });
    Object.keys(map).forEach(function (itemId) {
      map[itemId] = sortAnnotations(map[itemId]);
    });
    return map;
  }

  function hasAnnotation(itemId) {
    return annotationsForItem(itemId).length > 0;
  }

  function newLocalAnnotationId() {
    var hex = "0123456789abcdef";
    for (var attempt = 0; attempt < 30; attempt += 1) {
      var id = "ann-";
      for (var i = 0; i < 8; i += 1) id += hex.charAt(Math.floor(Math.random() * 16));
      if (!state.annotations[id]) return id;
    }
    return "ann-" + String(Date.now()).slice(-8);
  }

  // 로컬 annotation을 새 id로 저장하고 서버에 PUT(없으면 생성)으로 올린다.
  async function pushAnnotationSave(annId) {
    if (!state.session) return;
    var ann = state.annotations[annId];
    var seq = (state.annotationSeq[annId] || 0) + 1;
    state.annotationSeq[annId] = seq;
    try {
      if (!ann || annotationIsEmpty(ann)) {
        await api("/api/annotations/" + encodeURIComponent(annId), { method: "DELETE" });
        return;
      }
      var data = await api("/api/annotations/" + encodeURIComponent(annId), {
        method: "PUT",
        body: {
          item_id: ann.item_id,
          start_offset: ann.start_offset,
          end_offset: ann.end_offset,
          quote: ann.quote,
          highlighted: Boolean(ann.highlighted),
          tag: ann.tag || null,
          memo: ann.memo || "",
        },
      });
      if (state.annotationSeq[annId] !== seq) return;
      if (data && data.deleted) {
        delete state.annotations[annId];
      } else if (data && data.annotation) {
        var saved = normalizeAnnotation(data.annotation, annId);
        if (saved && !annotationIsEmpty(saved)) {
          if (saved.id !== annId) delete state.annotations[annId];
          state.annotations[saved.id] = saved;
        }
      }
      saveAnnotationsCache(state.annotations);
      renderChat();
    } catch (err) {
      /* 오프라인·서버 오류(404 포함): 로컬 캐시에 남겨 두고 다음 동기화 때 서버로 복원한다. */
    }
  }

  async function pushAnnotationDelete(annId) {
    if (!state.session) return;
    var seq = (state.annotationSeq[annId] || 0) + 1;
    state.annotationSeq[annId] = seq;
    try {
      await api("/api/annotations/" + encodeURIComponent(annId), { method: "DELETE" });
    } catch (err) {
      /* 401은 api()가 처리. 그 밖의 오류는 다음 동기화에서 다시 맞춘다. */
    }
  }

  async function loadAnnotations() {
    if (!state.session) return;
    try {
      var data = await api("/api/annotations");
      var server = normalizeAnnotationMap(data && data.annotations);
      var before = JSON.stringify(state.annotations);
      var merged = mergeAnnotations(state.annotations, server);
      // 로컬 캐시가 서버보다 새롭거나 서버에 없는 항목은 백업 복원 API로 서버에 되돌려 보낸다(Render 재배포 대비).
      var recover = [];
      Object.keys(merged).forEach(function (id) {
        var mine = merged[id];
        var theirs = server[id];
        if (!theirs || annotationTime(mine) > annotationTime(theirs)) recover.push(mine);
      });
      state.annotations = merged;
      state.annotationsLoaded = true;
      if (JSON.stringify(merged) !== before) {
        saveAnnotationsCache(merged);
        renderChat();
      }
      if (recover.length) restoreAnnotationsToServer(recover.slice(0, 500));
    } catch (err) {
      /* 401은 api()가 처리. 오프라인이면 캐시된 annotation을 그대로 유지한다. */
    }
  }

  async function restoreAnnotationsToServer(entries) {
    if (!state.session || !entries.length) return;
    try {
      await api("/api/admin/import-annotations", { method: "POST", body: { annotations: entries } });
    } catch (err) {
      /* 다음 동기화에서 다시 시도 */
    }
  }

  /* ---- DOM 텍스트 위치/선택 헬퍼 ---- */

  function isTextNode(node) {
    return Boolean(node) && (node.nodeType === 3 || node.tagName === "#TEXT");
  }

  function nodeTextOf(node) {
    if (!node) return "";
    if (isTextNode(node)) {
      if (node.nodeValue !== undefined && node.nodeValue !== null) return String(node.nodeValue);
      return String(node.textContent || "");
    }
    return "";
  }

  function childNodesOf(node) {
    if (!node) return [];
    if (node.childNodes !== undefined && node.childNodes !== null) return node.childNodes;
    return node.children || [];
  }

  function isNodeInside(root, target) {
    if (!root || !target) return false;
    if (root === target) return true;
    var kids = childNodesOf(root);
    for (var i = 0; i < kids.length; i += 1) {
      if (isNodeInside(kids[i], target)) return true;
    }
    return false;
  }

  function textLengthOf(node) {
    if (!node) return 0;
    if (isTextNode(node)) return nodeTextOf(node).length;
    var total = 0;
    var kids = childNodesOf(node);
    for (var i = 0; i < kids.length; i += 1) total += textLengthOf(kids[i]);
    return total;
  }

  function collectText(node) {
    if (!node) return "";
    if (isTextNode(node)) return nodeTextOf(node);
    var out = "";
    var kids = childNodesOf(node);
    for (var i = 0; i < kids.length; i += 1) out += collectText(kids[i]);
    return out;
  }

  // root 안의 (문자열 위치) → (텍스트 노드, offset) 지점
  function pointAtTextOffset(root, position) {
    var total = 0;
    var found = null;
    function walk(node) {
      if (found) return;
      if (isTextNode(node)) {
        var len = nodeTextOf(node).length;
        if (position <= total + len) {
          found = { node: node, offset: Math.max(0, position - total) };
          return;
        }
        total += len;
        return;
      }
      var kids = childNodesOf(node);
      for (var i = 0; i < kids.length; i += 1) walk(kids[i]);
    }
    walk(root);
    return found;
  }

  // root의 글이 시작하는 위치부터 (targetNode, targetOffset)까지의 문자 수
  function offsetAtPoint(root, targetNode, targetOffset) {
    var total = 0;
    var found = -1;
    function walk(node) {
      if (found >= 0) return;
      if (node === targetNode) {
        if (isTextNode(node)) {
          var off = Number(targetOffset) || 0;
          found = total + Math.max(0, Math.min(off, nodeTextOf(node).length));
          return;
        }
        var kids = childNodesOf(node);
        var count = Math.max(0, Math.min(Number(targetOffset) || 0, kids.length));
        var add = 0;
        for (var i = 0; i < count; i += 1) add += textLengthOf(kids[i]);
        found = total + add;
        return;
      }
      if (isTextNode(node)) {
        total += nodeTextOf(node).length;
        return;
      }
      var children = childNodesOf(node);
      for (var j = 0; j < children.length; j += 1) walk(children[j]);
    }
    walk(root);
    return found;
  }

  function findAgentBubbles(root) {
    var out = [];
    function walk(node) {
      if (!node) return;
      if (typeof node.getAttribute === "function" && node.getAttribute("data-agent-item")) out.push(node);
      var kids = childNodesOf(node);
      for (var i = 0; i < kids.length; i += 1) walk(kids[i]);
    }
    walk(root);
    return out;
  }

  function bubbleForNode(node) {
    var container = $("chat-messages");
    if (!container || !node) return null;
    var bubbles = findAgentBubbles(container);
    for (var i = 0; i < bubbles.length; i += 1) {
      if (isNodeInside(bubbles[i], node)) return bubbles[i];
    }
    return null;
  }

  function hasActiveTextSelection() {
    try {
      var sel = window.getSelection ? window.getSelection() : null;
      if (!sel || !sel.rangeCount || sel.isCollapsed) return false;
      return trimText(sel.toString() || "").length > 0;
    } catch (err) {
      return false;
    }
  }

  function clearNativeSelection() {
    try {
      var sel = window.getSelection ? window.getSelection() : null;
      if (sel && typeof sel.removeAllRanges === "function") sel.removeAllRanges();
    } catch (err) {
      /* ignore */
    }
  }

  function hasObservedSelection() {
    try {
      var sel = window.getSelection ? window.getSelection() : null;
      if (!sel || !sel.rangeCount || sel.isCollapsed) return false;
      return trimText(sel.toString() || "").length > 0;
    } catch (err) {
      return false;
    }
  }

  /* ---- 모드 토글 · 확정 바 ---- */

  function setAnnotMode(mode) {
    var next = mode === "highlight" || mode === "memo" || mode === "select" ? mode : null;
    if (state.annotMode === next) next = null; // 다시 누르면 해제
    var leavingSelect = state.annotMode === "select" && next !== "select";
    state.annotMode = next;
    state.pendingSelection = null;
    state.annotHintOverride = "";
    state.memoError = "";
    if (leavingSelect) state.selectIds = [];
    var memoInput = $("memo-input");
    if (memoInput) {
      memoInput.value = "";
      memoInput.removeAttribute("data-pending-key");
    }
    if (!next || next === "select") clearNativeSelection();
    updateAnnotToolbar();
    updateAnnotBars();
    renderChat(); // 선택 모드 체크박스·회의 묶음 버튼 표시 갱신
  }

  function updateAnnotToolbar() {
    var hl = $("mode-highlight");
    var memo = $("mode-memo");
    var sel = $("mode-select");
    var hint = $("annot-hint");
    var hlOn = state.annotMode === "highlight";
    var memoOn = state.annotMode === "memo";
    var selOn = state.annotMode === "select";
    if (hl) {
      hl.setAttribute("aria-pressed", hlOn ? "true" : "false");
      hl.classList.toggle("is-active", hlOn);
    }
    if (memo) {
      memo.setAttribute("aria-pressed", memoOn ? "true" : "false");
      memo.classList.toggle("is-active", memoOn);
    }
    if (sel) {
      sel.setAttribute("aria-pressed", selOn ? "true" : "false");
      sel.classList.toggle("is-active", selOn);
    }
    if (hint) {
      var text = state.annotHintOverride;
      if (!text) {
        if (hlOn) text = "AI 답변 글을 선택하면 적용/취소 바가 떠요 · 저장된 형광펜을 누르면 메모 편집";
        else if (memoOn) text = "메모를 남길 AI 답변 구간을 선택하세요 · 저장된 형광펜을 누르면 편집";
        else if (selOn) text = "복사할 말풍선을 체크하세요 · 회의 묶음은 회의 전체 선택 버튼으로 한 번에";
        else text = "🖍️ 형광펜 · 📝 메모 · ↗️ 선택 중 하나를 켜 보세요";
      }
      hint.textContent = text;
    }
  }

  function renderTagChips(container, selectedTag, onPick) {
    if (!container) return;
    container.textContent = "";
    ANNOTATION_TAGS.forEach(function (entry) {
      var chip = create("button", "tag-chip tag-chip--" + entry.key, entry.label);
      chip.type = "button";
      var pressed = selectedTag === entry.key;
      chip.setAttribute("aria-pressed", pressed ? "true" : "false");
      chip.setAttribute("data-tag-key", entry.key);
      chip.addEventListener("click", function () {
        onPick(entry.key);
      });
      container.append(chip);
    });
  }

  function updateAnnotBars() {
    var pending = state.pendingSelection;
    var hlBar = $("hl-bar");
    var memoBar = $("memo-bar");
    var showHl = Boolean(pending && state.annotMode === "highlight");
    var showMemo = Boolean(pending && state.annotMode === "memo");
    if (hlBar) hlBar.hidden = !showHl;
    if (memoBar) memoBar.hidden = !showMemo;
    updateSelectBar();
    if (!pending) return;
    var quoted = '"' + (pending.quote || "") + '"';
    if (showHl) {
      var hlQuote = $("hl-quote");
      if (hlQuote) hlQuote.textContent = quoted;
      renderTagChips($("hl-tags"), pending.tag || null, function (key) {
        if (!state.pendingSelection) return;
        state.pendingSelection.tag = state.pendingSelection.tag === key ? null : key;
        updateAnnotBars();
      });
      var hlNote = $("hl-note");
      if (hlNote) hlNote.textContent = state.annotHintOverride || "";
    }
    if (showMemo) {
      var memoQuote = $("memo-quote");
      if (memoQuote) memoQuote.textContent = quoted;
      renderTagChips($("memo-tags"), pending.tag || null, function (key) {
        if (!state.pendingSelection) return;
        state.pendingSelection.tag = state.pendingSelection.tag === key ? null : key;
        updateAnnotBars();
      });
      var memoInput = $("memo-input");
      var key = pending.itemId + ":" + pending.start + ":" + pending.end;
      if (memoInput && memoInput.getAttribute("data-pending-key") !== key) {
        memoInput.value = "";
        memoInput.setAttribute("data-pending-key", key);
      }
      var memoCount = $("memo-count");
      if (memoCount) memoCount.textContent = String((memoInput && memoInput.value) || "").length + " / " + MEMO_MAX_CHARS;
      var memoErr = $("memo-bar-error");
      if (memoErr) memoErr.textContent = state.memoError || "";
    }
  }

  // 블록 선택(window.getSelection)을 감지해 확정 바를 띄운다. 자동 저장하지 않는다(안드로이드 손잡이 조절 보호).
  function captureSelectionFromWindow() {
    if (state.annotMode !== "highlight" && state.annotMode !== "memo") return;
    if (state.annModal) return;
    var sel = null;
    try {
      sel = window.getSelection ? window.getSelection() : null;
    } catch (err) {
      sel = null;
    }
    if (!sel || !sel.rangeCount || sel.isCollapsed) return;
    var range = null;
    try {
      range = sel.getRangeAt(0);
    } catch (err) {
      range = null;
    }
    if (!range || range.collapsed) return;
    var bubble = bubbleForNode(range.startContainer);
    if (!bubble) bubble = bubbleForNode(range.endContainer);
    if (!bubble || !isNodeInside(bubble, range.endContainer)) return;
    var itemId = bubble.getAttribute("data-agent-item");
    var item = findFeedItem(itemId);
    var text = item && item.reply !== null && item.reply !== undefined ? String(item.reply) : collectText(bubble);
    var start = offsetAtPoint(bubble, range.startContainer, range.startOffset);
    var end = offsetAtPoint(bubble, range.endContainer, range.endOffset);
    if (start < 0 || end < 0 || end <= start) return;
    if (start > text.length) start = text.length;
    if (end > text.length) end = text.length;
    if (end <= start) return;
    var rawSelected = text.slice(start, end);
    var lead = rawSelected.length - rawSelected.replace(/^\s+/, "").length;
    var trail = rawSelected.length - rawSelected.replace(/\s+$/, "").length;
    if (lead + trail >= rawSelected.length) return;
    start += lead;
    end -= trail;
    var selected = text.slice(start, end);
    var prev = state.pendingSelection;
    if (prev && prev.itemId === itemId && prev.start === start && prev.end === end) return; // 같은 선택이면 태그 유지
    state.pendingSelection = {
      itemId: itemId,
      start: start,
      end: end,
      quote: selected.slice(0, ANNOTATION_QUOTE_MAX_CHARS),
      text: text,
      tag: null,
      memo: "",
    };
    state.annotHintOverride = "";
    state.memoError = "";
    updateAnnotToolbar();
    updateAnnotBars();
  }

  function clearPendingAnnotState() {
    state.pendingSelection = null;
    state.annotHintOverride = "";
    state.memoError = "";
    state.annModal = null;
    state.selectIds = [];
    var memoInput = $("memo-input");
    if (memoInput) {
      memoInput.value = "";
      memoInput.removeAttribute("data-pending-key");
    }
    var modal = $("ann-modal");
    if (modal) modal.hidden = true;
    updateAnnotBars();
    updateAnnotToolbar();
  }

  function cancelPendingSelection() {
    state.pendingSelection = null;
    state.annotHintOverride = "";
    state.memoError = "";
    state.annotMode = null; // 취소로도 모드 해제
    var memoInput = $("memo-input");
    if (memoInput) {
      memoInput.value = "";
      memoInput.removeAttribute("data-pending-key");
    }
    clearNativeSelection();
    updateAnnotToolbar();
    updateAnnotBars();
  }

  // 새 선택 구간에서 이미 하이라이트된 구간을 빼고 남는 조각들을 돌려준다(겹침 안전 처리).
  function trimSelectionAgainstExisting(itemId, start, end) {
    var pieces = [{ start: start, end: end }];
    annotationsForItem(itemId).forEach(function (ann) {
      if (ann.start_offset === null || ann.end_offset === null) return;
      var s = ann.start_offset;
      var e = ann.end_offset;
      if (e <= start || s >= end) return;
      var next = [];
      pieces.forEach(function (p) {
        if (e <= p.start || s >= p.end) {
          next.push(p);
          return;
        }
        if (p.start < s) next.push({ start: p.start, end: Math.min(s, p.end) });
        if (e < p.end) next.push({ start: Math.max(e, p.start), end: p.end });
      });
      pieces = next;
    });
    return pieces.filter(function (p) {
      return p.end > p.start;
    });
  }

  function createSpanAnnotationsFromPending(pending, pieces, memo) {
    var now = new Date().toISOString();
    var created = [];
    pieces.forEach(function (p) {
      var text = pending.text || "";
      var s = p.start;
      var e = p.end;
      // 겹침을 빼고 남은 조각의 앞뒤 공백은 다듬는다.
      var seg = text.slice(s, e);
      var lead = seg.length - seg.replace(/^\s+/, "").length;
      var trail = seg.length - seg.replace(/\s+$/, "").length;
      s += lead;
      e -= trail;
      if (e <= s) return;
      var quote = text.slice(s, e).slice(0, ANNOTATION_QUOTE_MAX_CHARS);
      var ann = normalizeAnnotation({
        id: newLocalAnnotationId(),
        item_id: pending.itemId,
        start_offset: s,
        end_offset: e,
        quote: quote,
        highlighted: true,
        tag: pending.tag || null,
        memo: memo || "",
        updated_at: now,
      });
      if (ann && !annotationIsEmpty(ann)) {
        state.annotations[ann.id] = ann;
        created.push(ann);
      }
    });
    return created;
  }

  function finishPendingApply() {
    state.pendingSelection = null;
    state.annotHintOverride = "";
    state.memoError = "";
    var memoInput = $("memo-input");
    if (memoInput) {
      memoInput.value = "";
      memoInput.removeAttribute("data-pending-key");
    }
    clearNativeSelection();
    updateAnnotToolbar();
    updateAnnotBars();
  }

  // 🖍️ 하이라이트 모드: 적용 → 선택 구간만 형광펜으로 저장(한 말풍선에 여러 구간 가능)
  function applyHighlightSelection() {
    var pending = state.pendingSelection;
    if (!pending || state.annotMode !== "highlight") return;
    var pieces = trimSelectionAgainstExisting(pending.itemId, pending.start, pending.end);
    if (!pieces.length) {
      state.annotHintOverride = "이미 하이라이트된 구간과 겹쳐 새로 칠할 부분이 없어요.";
      updateAnnotToolbar();
      updateAnnotBars();
      return;
    }
    var created = createSpanAnnotationsFromPending(pending, pieces, "");
    finishPendingApply();
    saveAnnotationsCache(state.annotations);
    renderChat();
    created.forEach(function (ann) {
      pushAnnotationSave(ann.id);
    });
  }

  // 📝 메모 모드: 저장 → 선택 구간 형광펜 + 메모 + 태그를 함께 저장
  function applyMemoSelection() {
    var pending = state.pendingSelection;
    if (!pending || state.annotMode !== "memo") return;
    var input = $("memo-input");
    var memo = trimText(input ? input.value : pending.memo || "");
    if (memo.length > MEMO_MAX_CHARS) memo = memo.slice(0, MEMO_MAX_CHARS);
    if (!memo) {
      state.memoError = "메모를 입력해 주세요.";
      updateAnnotBars();
      if (input && input.focus) {
        try {
          input.focus();
        } catch (err) {
          /* ignore */
        }
      }
      return;
    }
    state.memoError = "";
    var pieces = trimSelectionAgainstExisting(pending.itemId, pending.start, pending.end);
    if (!pieces.length) {
      state.annotHintOverride = "이미 하이라이트된 구간과 겹쳐 메모를 남길 부분이 없어요.";
      updateAnnotToolbar();
      updateAnnotBars();
      return;
    }
    var created = createSpanAnnotationsFromPending(pending, pieces, memo);
    finishPendingApply();
    saveAnnotationsCache(state.annotations);
    renderChat();
    created.forEach(function (ann) {
      pushAnnotationSave(ann.id);
    });
  }

  /* ---- 저장된 형광펜 팝업(메모 보기·수정 · 태그 변경 · 삭제) ---- */

  function renderAnnModalTags() {
    var container = $("ann-modal-tags");
    if (!container) return;
    var tag = state.annModal ? state.annModal.tag : null;
    renderTagChips(container, tag, function (key) {
      if (!state.annModal) return;
      state.annModal.tag = state.annModal.tag === key ? null : key;
      renderAnnModalTags();
    });
  }

  function openAnnotationModal(annId) {
    var ann = state.annotations[annId];
    if (!ann || annotationIsEmpty(ann)) return;
    state.annModal = { id: annId, tag: ann.tag || null };
    state.pendingSelection = null;
    state.memoError = "";
    if (state.annotMode) clearNativeSelection();
    updateAnnotBars();
    var modal = $("ann-modal");
    if (!modal) return;
    var legacy = isLegacyAnnotation(ann);
    var title = $("ann-modal-title");
    if (title) title.textContent = legacy ? "📝 말풍선 메모·태그" : "🖍️ 하이라이트 메모·태그";
    var quote = $("ann-modal-quote");
    if (quote) {
      if (legacy) {
        quote.textContent = "말풍선 전체에 남긴 메모예요.";
      } else if (ann.quote) {
        quote.textContent = '"' + ann.quote + '"';
      } else if (ann.start_offset !== null && ann.end_offset !== null) {
        var item = findFeedItem(ann.item_id);
        var text = item && item.reply ? String(item.reply) : "";
        quote.textContent = '"' + text.slice(ann.start_offset, ann.end_offset).slice(0, ANNOTATION_QUOTE_MAX_CHARS) + '"';
      } else {
        quote.textContent = "";
      }
    }
    var memoInput = $("ann-modal-memo");
    if (memoInput) memoInput.value = ann.memo || "";
    var counter = $("ann-modal-count");
    if (counter) counter.textContent = String(ann.memo || "").length + " / " + MEMO_MAX_CHARS;
    var err = $("ann-modal-error");
    if (err) err.textContent = "";
    renderAnnModalTags();
    modal.hidden = false;
    if (memoInput && memoInput.focus) {
      try {
        memoInput.focus();
      } catch (e) {
        /* ignore */
      }
    }
  }

  function closeAnnotationModal() {
    state.annModal = null;
    var modal = $("ann-modal");
    if (modal) modal.hidden = true;
    var err = $("ann-modal-error");
    if (err) err.textContent = "";
  }

  function saveAnnotationModal() {
    var edit = state.annModal;
    if (!edit) return;
    var ann = state.annotations[edit.id];
    if (!ann) {
      closeAnnotationModal();
      return;
    }
    var memoInput = $("ann-modal-memo");
    var memo = trimText(memoInput ? memoInput.value : "");
    if (memo.length > MEMO_MAX_CHARS) memo = memo.slice(0, MEMO_MAX_CHARS);
    var next = normalizeAnnotation(
      {
        id: ann.id,
        item_id: ann.item_id,
        start_offset: ann.start_offset,
        end_offset: ann.end_offset,
        quote: ann.quote,
        highlighted: ann.highlighted,
        tag: edit.tag || null,
        memo: memo,
        updated_at: new Date().toISOString(),
      },
      ann.id
    );
    if (!next || annotationIsEmpty(next)) {
      delete state.annotations[ann.id];
      saveAnnotationsCache(state.annotations);
      closeAnnotationModal();
      renderChat();
      pushAnnotationDelete(ann.id);
      return;
    }
    state.annotations[next.id] = next;
    saveAnnotationsCache(state.annotations);
    closeAnnotationModal();
    renderChat();
    pushAnnotationSave(next.id);
  }

  function deleteAnnotationModal() {
    var edit = state.annModal;
    if (!edit) return;
    var annId = edit.id;
    delete state.annotations[annId];
    saveAnnotationsCache(state.annotations);
    closeAnnotationModal();
    renderChat();
    pushAnnotationDelete(annId);
  }

  function toggleFocusOnly() {
    state.focusOnly = !state.focusOnly;
    renderChat();
  }

  // 에이전트 채팅방 '1회 질문' 대상: 개별(muse/pickle/gemini) 1명, 또는 '🌐 전체'(3명 · '제미나이 제외'가 켜져 있으면 2명).
  // 개별로 '✨ 제미나이'를 고른 경우에는 '제미나이 제외'와 무관하게 제미나이에게 보낸다.
  function chatSingleTargets() {
    if (state.chatTarget === "all") {
      return ALL_AGENT_TARGETS.filter(function (entry) {
        return state.includeGemini || entry.source !== "gemini";
      });
    }
    return ALL_AGENT_TARGETS.filter(function (entry) {
      return entry.target === state.chatTarget;
    });
  }

  // '1회 질문': 선택한 대상(개별 1명 또는 전체 3명·제외 시 2명)에게 source별로 meeting_turns: 1을 병렬 호출한다.
  // 일부가 실패해도 성공한 요청은 피드에 그대로 반영하고, 실패한 대상만 한 줄로 안내한다.
  // 모두 실패하면 입력창을 비우지 않아 바로 다시 보낼 수 있게 둔다.
  async function sendChatSingleQuestion(text, input) {
    var targets = chatSingleTargets();
    var failures = [];
    var successCount = 0;
    var unauthorized = false;

    var tasks = targets.map(function (entry, index) {
      var body = { message: text, source: entry.source, meeting_turns: 1, room_id: state.currentRoomId };
      return api("/api/muse-chat/send", { method: "POST", body: body })
        .then(function (item) {
          if (!item || !item.id) throw new ApiError("응답 형식이 올바르지 않아요.", 0);
          successCount += 1;
          return true;
        })
        .catch(function (err) {
          if (err && err.status === 401) unauthorized = true;
          failures.push({ order: index, entry: entry, error: err || new ApiError("전송에 실패했어요.", 0) });
          return false;
        });
    });

    await Promise.all(tasks);

    if (successCount > 0) {
      input.value = "";
      if (state.clearedId) {
        state.clearedId = null;
        updateClearButton();
      }
      await loadFeed(); // 전송 직후 피드를 한 번 즉시 동기화해 말풍선에 바로 보이게
    }
    if (failures.length && !unauthorized) {
      // 401은 api()가 로그인 화면으로 전환하므로 그 경우엔 문구를 덮지 않는다.
      failures.sort(function (a, b) { return a.order - b.order; });
      setText("chat-error", formatBatchFailure(targets.length, failures, successCount));
    }
  }

  async function sendChatMessage(event) {
    if (event) event.preventDefault();
    if (state.sendingChat) return;
    var input = $("chat-input");
    var text = input.value.trim();
    if (!text) {
      setText("chat-error", "보낼 내용을 적어 주세요.");
      input.focus();
      return;
    }
    state.sendingChat = true;
    setBusy($("chat-send"), true);
    setText("chat-error", "");
    try {
      if (state.chatMode === "meeting") {
        var body = {
          message: text,
          meeting_turns: state.meetingTurns,
          source: "web",
          include_gemini: Boolean(state.includeGemini),
          room_id: state.currentRoomId,
        };
        await api("/api/muse-chat/send", { method: "POST", body: body });
        input.value = "";
        if (state.clearedId) {
          state.clearedId = null;
          updateClearButton();
        }
        await loadFeed();
      } else {
        await sendChatSingleQuestion(text, input);
      }
    } catch (err) {
      if (err.status !== 401) setText("chat-error", err.message);
    } finally {
      state.sendingChat = false;
      setBusy($("chat-send"), false);
    }
  }

  /* ---- ↗️ 선택 모드 → 새 방으로 복사(/api/rooms/branch) ---- */

  function selectModeOn() {
    return state.annotMode === "select";
  }

  function isSelectedItem(itemId) {
    return state.selectIds.indexOf(itemId) >= 0;
  }

  // 현재 방에 표시되는 순서대로 선택된 item_id만 돌려준다(숨은 방·삭제된 항목 제외).
  function selectedItemIdsInRoom() {
    var ids = [];
    visibleRoomItems().forEach(function (item) {
      if (state.selectIds.indexOf(item.id) >= 0) ids.push(item.id);
    });
    return ids;
  }

  function meetingGroupItems(meetingId) {
    if (!meetingId) return [];
    return visibleRoomItems().filter(function (item) {
      return item.meeting_id === meetingId;
    });
  }

  function toggleSelectItem(itemId, force) {
    var idx = state.selectIds.indexOf(itemId);
    var select = force === undefined ? idx < 0 : Boolean(force);
    if (select && idx < 0) state.selectIds.push(itemId);
    if (!select && idx >= 0) state.selectIds.splice(idx, 1);
    updateSelectBar();
    renderChat();
  }

  function toggleMeetingSelection(meetingId) {
    var group = meetingGroupItems(meetingId);
    if (!group.length) return;
    var allSelected = group.every(function (item) {
      return isSelectedItem(item.id);
    });
    group.forEach(function (item) {
      var idx = state.selectIds.indexOf(item.id);
      if (!allSelected && idx < 0) state.selectIds.push(item.id);
      if (allSelected && idx >= 0) state.selectIds.splice(idx, 1);
    });
    updateSelectBar();
    renderChat();
  }

  function updateSelectBar() {
    var bar = $("select-bar");
    var countNode = $("select-count");
    var copyBtn = $("select-copy");
    var on = selectModeOn();
    if (bar) bar.hidden = !on;
    var count = selectedItemIdsInRoom().length;
    if (countNode) countNode.textContent = "선택한 " + count + "개";
    if (copyBtn) copyBtn.disabled = !on || count === 0 || state.branchBusy;
  }

  function buildSelectCheck(item) {
    var selected = isSelectedItem(item.id);
    var button = create("button", "select-check" + (selected ? " is-selected" : ""), selected ? "☑" : "☐");
    button.type = "button";
    button.setAttribute("data-select-item", item.id);
    button.setAttribute("aria-pressed", selected ? "true" : "false");
    button.setAttribute("aria-label", selected ? "선택 해제" : "선택");
    button.title = "복사할 말풍선 선택";
    button.addEventListener("click", function (event) {
      if (event && event.stopPropagation) event.stopPropagation();
      toggleSelectItem(item.id);
    });
    return button;
  }

  function buildCopiedBadge(item) {
    if (!item || !item.copied_from_id) return null;
    var badge = create("span", "copied-badge", "복사됨");
    badge.setAttribute("data-copied-badge", item.id);
    badge.title = "새 방으로 복사된 말풍선";
    return badge;
  }

  // 회의 묶음(meeting_id) 헤더: 회의 전체 선택 (N턴) 버튼
  function renderMeetingSelectHeader(item) {
    var group = meetingGroupItems(item.meeting_id);
    var turns = Number(item.max_turns) || group.length || 0;
    var allSelected =
      group.length > 0 &&
      group.every(function (it) {
        return isSelectedItem(it.id);
      });
    var wrap = create("div", "meeting-select-head");
    var button = create(
      "button",
      "meeting-select-btn" + (allSelected ? " is-selected" : ""),
      (allSelected ? "회의 선택 해제" : "회의 전체 선택") + " (" + turns + "턴)"
    );
    button.type = "button";
    button.setAttribute("data-select-meeting", item.meeting_id);
    button.setAttribute("aria-pressed", allSelected ? "true" : "false");
    button.addEventListener("click", function (event) {
      if (event && event.stopPropagation) event.stopPropagation();
      toggleMeetingSelection(item.meeting_id);
    });
    wrap.append(button);
    return wrap;
  }

  // 새 방 이름 기본 추천: 첫 선택 항목 앞부분 요약 — 예) “이어서: 내년 AI 활용…” (1~30자)
  function recommendedBranchName() {
    var ids = selectedItemIdsInRoom();
    var first = ids.length ? findFeedItem(ids[0]) : null;
    var source = "";
    if (first) {
      source = first.meeting_id
        ? stripMeetingHeader(first.topic || first.message || "")
        : stripMeetingHeader(first.message || "");
    }
    source = String(source || "")
      .replace(/\s+/g, " ")
      .replace(/^\s+|\s+$/g, "");
    var prefix = "이어서: ";
    if (!source) return prefix + "이어 대화";
    var maxBody = ROOM_NAME_MAX_CHARS - prefix.length;
    var body = source;
    if (body.length > maxBody) {
      body = body.slice(0, maxBody - 1).replace(/\s+$/g, "") + "…";
    }
    return prefix + body;
  }

  function showChatToast(message) {
    var node = $("chat-toast");
    if (!node) return;
    node.textContent = message || "";
    node.hidden = !message;
    if (state.toastTimer && typeof clearTimeout === "function") clearTimeout(state.toastTimer);
    state.toastTimer = null;
    if (message && typeof setTimeout === "function") {
      state.toastTimer = setTimeout(function () {
        state.toastTimer = null;
        hideChatToast();
      }, 4000);
    }
  }

  function hideChatToast() {
    var node = $("chat-toast");
    if (!node) return;
    node.hidden = true;
    node.textContent = "";
  }

  function openBranchModal() {
    var ids = selectedItemIdsInRoom();
    if (!ids.length) return;
    var modal = $("branch-modal");
    if (!modal) return;
    setText("branch-modal-error", "");
    var input = $("branch-name-input");
    if (input) {
      input.value = recommendedBranchName();
      try {
        input.focus();
        if (typeof input.select === "function") input.select();
      } catch (err) {
        /* ignore */
      }
    }
    modal.hidden = false;
  }

  function closeBranchModal() {
    var modal = $("branch-modal");
    if (modal) modal.hidden = true;
    setText("branch-modal-error", "");
  }

  // 새 방으로 복사 성공: 로컬 rooms·feedItems·annotations 병합 → 새 방으로 즉시 전환 → 선택 모드 종료 → 안내 토스트
  function applyBranchResult(data) {
    var room = data.room;
    if (!state.rooms.some(function (r) { return r.id === room.id; })) state.rooms.push(room);
    state.rooms = normalizeRooms(state.rooms);
    var newItems = Array.isArray(data.items) ? data.items : [];
    state.feedItems = mergeFeedItems(state.feedItems, newItems);
    saveFeedCache(state.feedItems);
    var newAnnotations = normalizeAnnotationMap(data.annotations);
    if (Object.keys(newAnnotations).length) {
      state.annotations = mergeAnnotations(state.annotations, newAnnotations);
      saveAnnotationsCache(state.annotations);
    }
    // 선택 모드 종료
    state.annotMode = null;
    state.selectIds = [];
    state.pendingSelection = null;
    state.annotHintOverride = "";
    state.memoError = "";
    // 새 방으로 즉시 전환
    state.clearedId = null;
    state.currentRoomId = room.id;
    saveCurrentRoomId(room.id);
    setText("room-error", "");
    updateClearButton();
    renderRoomBar();
    renderChat();
    updateAnnotToolbar();
    updateAnnotBars();
    var itemCount = typeof data.copied_items_count === "number" ? data.copied_items_count : newItems.length;
    var annCount =
      typeof data.copied_annotations_count === "number"
        ? data.copied_annotations_count
        : Object.keys(newAnnotations).length;
    showChatToast(itemCount + "개 메시지 · " + annCount + "개 표시 복사됨");
  }

  async function createBranchFromModal() {
    if (state.branchBusy) return;
    var input = $("branch-name-input");
    var name = String(input && input.value !== undefined ? input.value : "")
      .replace(/\s+/g, " ")
      .replace(/^\s+|\s+$/g, "");
    if (!name) {
      setText("branch-modal-error", "방 이름을 입력해 주세요.");
      return;
    }
    if (name.length > ROOM_NAME_MAX_CHARS) {
      setText("branch-modal-error", "방 이름은 " + ROOM_NAME_MAX_CHARS + "자 이하로 입력해 주세요.");
      return;
    }
    var itemIds = selectedItemIdsInRoom();
    if (!itemIds.length) {
      setText("branch-modal-error", "복사할 말풍선을 먼저 선택해 주세요.");
      return;
    }
    state.branchBusy = true;
    setBusy($("branch-create"), true);
    updateSelectBar();
    setText("branch-modal-error", "");
    try {
      var data = await api("/api/rooms/branch", {
        method: "POST",
        body: { name: name, item_ids: itemIds, copy_annotations: true },
      });
      var room = data && data.room;
      if (!room || typeof room.id !== "string") throw new ApiError("새 방을 만들지 못했어요.", 0);
      closeBranchModal();
      applyBranchResult(data);
    } catch (err) {
      if (err && err.status === 401) {
        closeBranchModal();
        return;
      }
      setText("branch-modal-error", (err && err.message) || "새 방으로 복사하지 못했어요.");
    } finally {
      state.branchBusy = false;
      setBusy($("branch-create"), false);
      updateSelectBar();
    }
  }

  function cancelSelectMode() {
    state.selectIds = [];
    if (state.annotMode === "select") state.annotMode = null;
    updateAnnotToolbar();
    updateAnnotBars();
    renderChat();
  }

  function renderMyBubble(item, displayText) {
    var wrap = create("div", "msg msg--me");
    var meta = create("div", "msg-meta");
    if (selectModeOn()) meta.append(buildSelectCheck(item));
    meta.append(create("span", "msg-name", "나"));
    if (item.meeting_id) meta.append(create("span", "turn-badge", turnBadge(item)));
    var copied = buildCopiedBadge(item);
    if (copied) meta.append(copied);
    meta.append(create("time", "msg-time", formatTime(item.created_at)));
    wrap.append(meta);

    var row = create("div", "msg-row");
    row.append(create("div", "bubble bubble--me", displayText));
    row.append(create("div", "avatar avatar--me", "🙋"));
    wrap.append(row);
    return wrap;
  }

  function appendTextNode(parent, text) {
    if (text === undefined || text === null || text === "") return;
    parent.append(document.createTextNode(String(text)));
  }

  // 말풍선 안 텍스트를 구간(<mark class="hl-span">) 조각으로 나춬다. 겹치면 안전하게 앞 구간 우선으로 잘라낸다.
  function spanRangesForBubble(anns, textLength) {
    var spans = (anns || []).filter(function (ann) {
      return ann.start_offset !== null && ann.end_offset !== null && ann.end_offset > ann.start_offset;
    });
    spans.sort(function (a, b) {
      return a.start_offset - b.start_offset || a.end_offset - b.end_offset;
    });
    var out = [];
    var cursor = 0;
    spans.forEach(function (ann) {
      var s = Math.max(ann.start_offset, cursor);
      var e = Math.min(ann.end_offset, textLength);
      if (e <= s) return;
      out.push({ start: s, end: e, id: ann.id, tag: ann.tag || null });
      cursor = e;
    });
    return out;
  }

  function buildBubbleBody(bubble, text, spans) {
    bubble.textContent = "";
    if (!spans.length) {
      appendTextNode(bubble, text);
      return;
    }
    var cursor = 0;
    spans.forEach(function (sp) {
      if (sp.start > cursor) appendTextNode(bubble, text.slice(cursor, sp.start));
      var mark = create("mark", "hl-span" + (sp.tag ? " hl-span--" + sp.tag : ""));
      mark.setAttribute("data-annot-id", sp.id);
      mark.setAttribute("title", "메모 보기·수정");
      mark.append(document.createTextNode(text.slice(sp.start, sp.end)));
      bubble.append(mark);
      cursor = sp.end;
    });
    if (cursor < text.length) appendTextNode(bubble, text.slice(cursor));
  }

  function collectMarks(root) {
    var out = [];
    function walk(node) {
      if (!node) return;
      if (typeof node.getAttribute === "function" && node.getAttribute("data-annot-id")) out.push(node);
      var kids = childNodesOf(node);
      for (var i = 0; i < kids.length; i += 1) walk(kids[i]);
    }
    walk(root);
    return out;
  }

  function renderAgentBubble(item, anns) {
    anns = anns || annotationsForItem(item.id);
    var agent = agentFor(item.source);
    var text = String(item.reply || "");
    var legacy = null;
    anns.forEach(function (ann) {
      if (isLegacyAnnotation(ann)) legacy = ann;
    });
    var legacyHighlighted = Boolean(legacy && legacy.highlighted);
    var spans = spanRangesForBubble(anns, text.length);
    var wrap = create("div", "msg msg--agent");
    var row = create("div", "msg-row");
    row.append(create("div", "avatar avatar--" + agent.key, agent.avatar));

    var body = create("div", "msg-body");
    var meta = create("div", "msg-meta");
    if (selectModeOn()) meta.append(buildSelectCheck(item));
    meta.append(create("span", "msg-name", agent.name));
    if (item.meeting_id) meta.append(create("span", "turn-badge", turnBadge(item)));
    var copiedBadge = buildCopiedBadge(item);
    if (copiedBadge) meta.append(copiedBadge);
    meta.append(create("time", "msg-time", formatTime(item.replied_at || item.created_at)));
    body.append(meta);

    var bubble = create("div", "bubble bubble--" + agent.key + (legacyHighlighted ? " is-highlighted" : ""));
    bubble.setAttribute("data-agent-item", item.id);
    buildBubbleBody(bubble, text, spans);
    // 저장된 형광펜(<mark>) 클릭/탭 → 메모 보기·수정·태그 변경·삭제 팝업
    collectMarks(bubble).forEach(function (mark) {
      mark.addEventListener("click", function (event) {
        if (event && event.preventDefault) event.preventDefault();
        if (hasActiveTextSelection()) return; // 드래그 선택 중 클릭은 팝업을 열지 않는다
        var annId = mark.getAttribute("data-annot-id");
        if (annId) openAnnotationModal(annId);
      });
    });
    if (legacy) {
      bubble.addEventListener("click", function (event) {
        if (hasActiveTextSelection()) return;
        var t = event && event.target;
        while (t && t !== bubble) {
          if (typeof t.getAttribute === "function" && t.getAttribute("data-annot-id")) return;
          t = t.parentNode || null;
        }
        openAnnotationModal(legacy.id);
      });
    }
    body.append(bubble);

    // 저장된 메모·태그 카드 (말풍선 아래) — 누르면 같은 편집 팝업
    anns.forEach(function (ann) {
      if (annotationIsEmpty(ann)) return;
      var legacyAnn = isLegacyAnnotation(ann);
      if (!legacyAnn && !ann.memo && !ann.tag) return; // 형광펜만 있는 구간은 카드 없이 표시
      if (legacyAnn && !ann.memo && !ann.tag && !ann.highlighted) return;
      var card = create("button", "memo-card");
      card.type = "button";
      card.setAttribute("data-memo-card", ann.id);
      card.setAttribute("data-annot-card", ann.id);
      card.append(create("span", "memo-card-label", legacyAnn ? "📝 내 메모" : "📝 구간 메모"));
      if (!legacyAnn && ann.quote) {
        card.append(create("span", "memo-card-quote", '"' + ann.quote + '"'));
      }
      var tagLabel = annotationTagLabel(ann.tag);
      if (tagLabel) card.append(create("span", "memo-card-tag", tagLabel));
      if (ann.memo) {
        card.append(create("span", "memo-card-text", ann.memo));
      } else if (legacyAnn) {
        card.append(create("span", "memo-card-text memo-card-empty", "메모 없음 · 눌러서 편집"));
      }
      card.addEventListener("click", function () {
        openAnnotationModal(ann.id);
      });
      body.append(card);
    });

    row.append(body);
    wrap.append(row);
    return wrap;
  }

  function renderRelayBadge(item) {
    var agent = agentFor(item.source);
    var done = item.status === "done" && Boolean(item.reply);
    var text = done
      ? "🤝 회의의 " + item.turn_index + "/" + item.max_turns + " · " + agent.name + " 답변 도착"
      : "🤝 회의의 " + item.turn_index + "/" + item.max_turns + " · " + agent.name + "에게 전달 중";
    return create("div", "relay-badge", text);
  }

  function pendingLineFor(item, alignClass) {
    var check = selectModeOn() ? buildSelectCheck(item) : null;
    if (item.error) {
      var wrap = create("p", "pending-line " + alignClass + " pending-line--error");
      if (check) {
        wrap.append(check);
        wrap.append(document.createTextNode(" "));
      }
      wrap.append(create("span", "", "⚠️ " + item.error));
      if (item.source === "gemini") {
        wrap.append(document.createTextNode(" "));
        var retry = create("button", "retry-button", "다시 시도");
        retry.type = "button";
        retry.addEventListener("click", function () {
          retryGemini(item.id);
        });
        wrap.append(retry);
      }
      return wrap;
    }
    var line = create("p", "pending-line " + alignClass);
    if (check) {
      line.append(check);
      line.append(document.createTextNode(" "));
    }
    line.append(document.createTextNode("⏳ 다음 답변을 기다려요"));
    return line;
  }

  async function retryGemini(itemId) {
    setText("chat-error", "");
    try {
      await api("/api/gemini-chat/retry", { method: "POST", body: { id: itemId } });
      await loadFeed();
    } catch (err) {
      if (err.status !== 401) setText("chat-error", err.message);
    }
  }

  function updateChatStatus(items) {
    if (!items) items = visibleRoomItems();
    var pending = items.filter(function (it) {
      return it.status === "pending";
    });
    var last = items.length ? items[items.length - 1] : null;
    var text;
    if (pending.length) {
      var p = pending[pending.length - 1];
      var who = agentFor(p.source).name;
      var multiSingle = pending.length > 1 && pending.every(function (it) { return !it.meeting_id; });
      if (p.error) text = "⚠️ " + who + " 응답 실패 · 다시 시도해 주세요";
      else if (p.meeting_id) text = "⏳ 다음 답변을 기다려요 · 회의의 " + p.turn_index + "/" + p.max_turns + " (" + who + " 차례)";
      else if (multiSingle) {
        var names = [];
        pending.forEach(function (it) {
          var name = agentFor(it.source).name;
          if (names.indexOf(name) < 0) names.push(name);
        });
        text = "⏳ 답변 대기 중 · " + pending.length + "건 (" + names.join(" · ") + ")";
      } else text = "⏳ 다음 답변을 기다려요 · " + who + " 차례";
    } else if (last && last.meeting_id) {
      text = "✅ 회의 종료 · 회의의 " + last.turn_index + "/" + last.max_turns;
    } else if (last) {
      text = "✓ 답변 완료";
    } else {
      text = "아직 대화가 없어요";
    }
    $("chat-status").textContent = text + " · 28초마다 동기화";
  }

  function visibleRoomItems() {
    var items = state.feedItems.filter(function (item) {
      return (item.room_id || "general") === state.currentRoomId;
    });
    if (state.clearedId) {
      var clearedIndex = -1;
      for (var i = 0; i < items.length; i += 1) {
        if (items[i].id === state.clearedId) {
          clearedIndex = i;
          break;
        }
      }
      if (clearedIndex >= 0) items = items.slice(clearedIndex + 1);
      else {
        state.clearedId = null;
        updateClearButton();
      }
    }
    return items;
  }

  function annotatedBubbleCount(items, byItem) {
    var index = byItem || groupAnnotationsByItem();
    var count = 0;
    (items || []).forEach(function (item) {
      if (item.status === "done" && item.reply && index[item.id] && index[item.id].length) count += 1;
    });
    return count;
  }

  function updateFocusButton(count) {
    var button = $("focus-toggle");
    if (!button) return;
    var n = typeof count === "number" ? count : annotatedBubbleCount(visibleRoomItems());
    button.setAttribute("aria-pressed", state.focusOnly ? "true" : "false");
    var badge = $("focus-count");
    if (badge) badge.textContent = String(n);
  }

  function renderChat() {
    var container = $("chat-messages");
    if (!container) return;
    var wasNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
    var firstRender = !container.dataset.rendered;

    var byItem = groupAnnotationsByItem();
    var roomItems = visibleRoomItems();
    var annotatedCount = annotatedBubbleCount(roomItems, byItem);
    var items = roomItems;
    if (state.focusOnly) {
      items = roomItems.filter(function (item) {
        return item.status === "done" && Boolean(item.reply) && byItem[item.id] && byItem[item.id].length;
      });
    }

    container.textContent = "";
    container.hidden = items.length === 0;
    var empty = $("chat-empty");
    if (empty) {
      empty.hidden = items.length > 0;
      if (state.focusOnly) empty.textContent = "🖍️ 모아 보기에 표시할 하이라이트·메모가 없어요.";
      else empty.textContent = "아직 대화가 없어요. 아래에서 첫 질문이나 회의를 시작해 보세요.";
    }

    var lastMeetingId = null;
    for (var j = 0; j < items.length; j += 1) {
      var item = items[j];
      var itemAnns = byItem[item.id] || [];
      if (state.focusOnly) {
        container.append(renderAgentBubble(item, itemAnns)); // 모아 보기: 하이라이트·메모가 달린 AI 말풍선만
        continue;
      }
      if (item.meeting_id) {
        var firstTurn = Number(item.turn_index) === 1;
        // ↗️ 선택 모드: 회의 묶음 첫 말풍선 위에 '회의 전체 선택 (N턴)' 버튼
        if (selectModeOn() && item.meeting_id !== lastMeetingId) {
          container.append(renderMeetingSelectHeader(item));
        }
        if (firstTurn) {
          container.append(renderMyBubble(item, stripMeetingHeader(item.topic || item.message || "")));
        } else {
          container.append(renderRelayBadge(item)); // 2턴 이후 중계문은 가운데 한 줄 배지로 접어 표시(펼치기 없음)
        }
        if (item.status === "done" && item.reply) container.append(renderAgentBubble(item, itemAnns));
        else container.append(pendingLineFor(item, firstTurn ? "pending-line--right" : "pending-line--center"));
        lastMeetingId = item.meeting_id;
      } else {
        lastMeetingId = null;
        container.append(renderMyBubble(item, stripMeetingHeader(item.message || "")));
        if (item.status === "done" && item.reply) container.append(renderAgentBubble(item, itemAnns));
        else container.append(pendingLineFor(item, "pending-line--right"));
      }
    }

    updateFocusButton(annotatedCount);
    updateChatStatus(roomItems);
    updateClearButton();
    updateSelectBar();
    container.dataset.rendered = "1";
    if (items.length && (wasNearBottom || firstRender)) {
      container.scrollTop = container.scrollHeight;
    }
  }

  /* ------------------------------------------------------------ 모아 보기 · 마크다운 복사 */

  function annotationTagLabel(tag) {
    for (var i = 0; i < ANNOTATION_TAGS.length; i += 1) {
      if (ANNOTATION_TAGS[i].key === tag) return ANNOTATION_TAGS[i].label;
    }
    return "";
  }

  function currentRoom() {
    for (var i = 0; i < state.rooms.length; i += 1) {
      if (state.rooms[i].id === state.currentRoomId) return state.rooms[i];
    }
    return { id: "general", name: "기본 방" };
  }

  // 말풍선 하나에 달린 annotation들을 마크다운 인용문·태그·메모 블록으로 정리한다.
  function annotationMarkdownBlocks(anns) {
    var lines = [];
    (anns || []).forEach(function (ann) {
      if (!ann || annotationIsEmpty(ann)) return;
      var block = [];
      var tagText = annotationTagLabel(ann.tag);
      if (isLegacyAnnotation(ann)) {
        if (ann.highlighted) block.push("🖍️ **하이라이트**" + (tagText ? " · " + tagText : ""));
        else if (tagText) block.push("🏷️ " + tagText);
        if (ann.memo) {
          if (block.length) block.push("");
          block.push("> 📝 **메모:** " + String(ann.memo).replace(/\n/g, "\n> "));
        }
      } else {
        var head = [];
        if (ann.highlighted) head.push("🖍️ **하이라이트**");
        if (tagText) head.push(tagText);
        if (head.length) block.push("> " + head.join(" · "));
        if (ann.quote) block.push('> "' + String(ann.quote).replace(/\r?\n/g, " ") + '"');
        if (ann.memo) {
          if (block.length) block.push(">");
          block.push("> 📝 **메모:** " + String(ann.memo).replace(/\n/g, "\n> "));
        }
      }
      if (block.length) {
        lines = lines.concat(block, [""]);
      }
    });
    return lines;
  }

  function buildMarkdown() {
    var room = currentRoom();
    var roomItems = visibleRoomItems();
    var byItem = groupAnnotationsByItem();
    var lines = [];
    lines.push("# 🏢 AI 비서실 · " + room.name + (state.focusOnly ? " (모아 보기)" : ""));
    lines.push("");
    lines.push("_내보낸 시각: " + formatDateTime(new Date().toISOString()) + "_");
    lines.push("");
    var count = 0;
    for (var i = 0; i < roomItems.length; i += 1) {
      var item = roomItems[i];
      var anns = byItem[item.id] || [];
      var hasReply = item.status === "done" && Boolean(item.reply);
      if (state.focusOnly && !(hasReply && anns.length)) continue;
      var agent = agentFor(item.source);
      var isFirstTurn = !item.meeting_id || Number(item.turn_index || 1) === 1;
      var question = "";
      if (isFirstTurn) {
        question = item.meeting_id
          ? stripMeetingHeader(item.topic || item.message || "")
          : stripMeetingHeader(item.message || "");
      }
      if (question && !(item.meeting_id && Number(item.turn_index || 1) !== 1)) {
        lines.push("## 🙋 나");
        lines.push("");
        lines.push(question);
        lines.push("");
      }
      if (hasReply) {
        var heading = "### " + agent.avatar + " " + agent.name;
        if (item.meeting_id) heading += " (회의 " + item.turn_index + "/" + item.max_turns + ")";
        heading += " · " + formatDateTime(item.replied_at || item.created_at);
        lines.push(heading);
        lines.push("");
        lines.push(item.reply || "");
        lines.push("");
        var annBlocks = annotationMarkdownBlocks(anns);
        if (annBlocks.length) lines = lines.concat(annBlocks);
      } else {
        lines.push("### " + agent.avatar + " " + agent.name + " · ⏳ 대기 중");
        lines.push("");
      }
      count += 1;
    }
    if (!count) {
      lines.push(state.focusOnly ? "_모아 보기에 표시할 하이라이트·메모가 없어요._" : "_대화가 없어요._");
      lines.push("");
    }
    return lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "") + "\n";
  }

  function openMdModal(markdown) {
    var modal = $("md-modal");
    var output = $("md-output");
    if (output) {
      output.value = markdown;
      try {
        output.focus();
        if (output.select) output.select();
      } catch (err) {
        /* ignore */
      }
    }
    if (modal) modal.hidden = false;
  }

  function closeMdModal() {
    var modal = $("md-modal");
    if (modal) modal.hidden = true;
  }

  async function copyMarkdown() {
    var markdown = buildMarkdown();
    var copied = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(markdown);
        copied = true;
      }
    } catch (err) {
      copied = false;
    }
    if (copied) {
      var button = $("md-copy");
      if (button) {
        button.textContent = "✓ 복사됨";
        if (typeof setTimeout === "function") {
          setTimeout(function () {
            if (button.textContent === "✓ 복사됨") button.textContent = "📋 MD 복사";
          }, 1800);
        }
      }
      return;
    }
    openMdModal(markdown);
  }

  function updateClearButton() {
    var button = $("clear-toggle");
    var active = Boolean(state.clearedId);
    button.textContent = active ? "↩️ 되돌리기" : "🧹 정리";
    button.setAttribute("aria-pressed", active ? "true" : "false");
    $("clear-note").hidden = !active;
    button.disabled = !active && visibleRoomItems().length === 0;
  }

  function toggleClear() {
    // 화면 표시에서만 동작한다. 서버 데이터는 건드리지 않는다.
    if (state.clearedId) {
      state.clearedId = null;
    } else {
      var roomItems = visibleRoomItems();
      var last = roomItems.length ? roomItems[roomItems.length - 1] : null;
      if (!last) return;
      state.clearedId = last.id;
    }
    updateClearButton();
    renderChat();
  }

  /* ------------------------------------------------------------ 탭 3: 프롬프트 */

  function formatDateTime(iso) {
    if (!iso) return "";
    var date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "";
    try {
      return date.toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });
    } catch (err) {
      return "";
    }
  }

  function updatePromptCount() {
    var input = $("prompt-input");
    var count = $("prompt-count");
    if (!input || !count) return;
    var length = input.value.length;
    count.textContent = length + " / " + PROMPT_MAX_CHARS;
    count.classList.toggle("is-limit", length >= PROMPT_MAX_CHARS);
  }

  function setPromptFeedback(message, kind) {
    var node = $("prompt-feedback");
    if (!node) return;
    node.textContent = message || "";
    node.className = "prompt-feedback" + (kind ? " is-" + kind : "");
  }

  function updatePromptButtons() {
    var settings = state.promptSettings;
    var loaded = Boolean(settings);
    var save = $("prompt-save");
    var reset = $("prompt-reset");
    var input = $("prompt-input");
    if (save) save.disabled = state.promptBusy || !loaded;
    if (reset) {
      var defaultText = settings && typeof settings.default_prompt === "string" ? settings.default_prompt : "";
      var differsFromDefault = Boolean(input) && input.value.trim() !== defaultText.trim();
      reset.disabled = state.promptBusy || !loaded || (!settings.is_custom && !differsFromDefault);
    }
  }

  // 서버 응답({ prompt, default_prompt, is_custom, updated_at })을 배지·입력창에 반영한다.
  function applyPromptSettings(settings, fillInput) {
    state.promptSettings = settings && typeof settings.prompt === "string" ? settings : null;
    var current = state.promptSettings;
    var custom = Boolean(current && current.is_custom);
    var badge = $("prompt-badge");
    if (badge) {
      badge.textContent = custom ? "사용자 수정됨" : "기본값 사용 중";
      badge.classList.toggle("prompt-badge--custom", custom);
    }
    var updated = $("prompt-updated");
    if (updated) updated.textContent = custom && current.updated_at ? "마지막 수정 " + formatDateTime(current.updated_at) : "";
    if (fillInput) {
      $("prompt-input").value = current ? current.prompt : "";
      updatePromptCount();
    }
    updatePromptButtons();
  }

  async function loadPromptSettings() {
    if (!state.session || state.promptBusy) return;
    var badge = $("prompt-badge");
    if (badge) {
      badge.textContent = "불러오는 중…";
      badge.classList.remove("prompt-badge--custom");
    }
    try {
      var data = await api("/api/settings/prompt");
      setPromptFeedback("", "");
      applyPromptSettings(data, true);
    } catch (err) {
      if (err.status === 401) return; // api()가 로그인 화면으로 전환
      if (badge) badge.textContent = "불러오기 실패";
      setPromptFeedback("⚠️ " + (err.message || "프롬프트를 불러오지 못했어요."), "error");
      updatePromptButtons();
    }
  }

  async function savePromptSettings() {
    if (state.promptBusy) return;
    var input = $("prompt-input");
    var text = input.value.trim();
    if (text.length > PROMPT_MAX_CHARS) {
      setPromptFeedback("⚠️ 프롬프트는 " + PROMPT_MAX_CHARS + "자 이하로 적어 주세요. (현재 " + text.length + "자)", "error");
      return;
    }
    state.promptBusy = true;
    updatePromptButtons();
    setPromptFeedback("저장 중…", "");
    try {
      var data = await api("/api/settings/prompt", { method: "POST", body: { prompt: text } });
      applyPromptSettings(data, true);
      if (data && data.is_custom) {
        setPromptFeedback("✓ 저장했어요. 제미나이·자동 회의(피클·뮤즈)에 바로 반영돼요.", "success");
      } else {
        setPromptFeedback("✓ 기본값으로 되돌렸어요. 제미나이·자동 회의(피클·뮤즈)에 바로 반영돼요.", "success");
      }
    } catch (err) {
      if (err.status !== 401) setPromptFeedback("⚠️ " + (err.message || "저장하지 못했어요."), "error");
    } finally {
      state.promptBusy = false;
      updatePromptButtons();
    }
  }

  async function resetPromptSettings() {
    if (state.promptBusy) return;
    state.promptBusy = true;
    updatePromptButtons();
    setPromptFeedback("되돌리는 중…", "");
    try {
      var data = await api("/api/settings/prompt", { method: "POST", body: { reset: true } });
      applyPromptSettings(data, true);
      setPromptFeedback("✓ 기본값으로 되돌렸어요. 제미나이·자동 회의(피클·뮤즈)에 바로 반영돼요.", "success");
    } catch (err) {
      if (err.status !== 401) setPromptFeedback("⚠️ " + (err.message || "기본값으로 되돌리지 못했어요."), "error");
    } finally {
      state.promptBusy = false;
      updatePromptButtons();
    }
  }

  /* ------------------------------------------------------------ 폴링 */

  function stopTimers() {
    if (state.timers.office) clearInterval(state.timers.office);
    if (state.timers.chat) clearInterval(state.timers.chat);
    state.timers.office = null;
    state.timers.chat = null;
  }

  function startTimers() {
    stopTimers();
    state.timers.office = setInterval(function () {
      if (!document.hidden) syncOfficeReplies(); // 25초 폴링
    }, OFFICE_POLL_MS);
    state.timers.chat = setInterval(function () {
      if (!document.hidden) {
        loadFeed(); // 28초마다 피드 동기화
        if (state.tab === "chat") loadAnnotations(); // 하이라이트·메모 서버 동기화
      }
    }, CHAT_POLL_MS);
  }

  /* ------------------------------------------------------------ 초기화 */

  function bindControls() {
    $("logout-button").addEventListener("click", function () {
      logout("로그아웃했어요.");
    });

    $("office-send").addEventListener("click", sendOfficeQuestion);
    $("office-input").addEventListener("keydown", function (event) {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        sendOfficeQuestion();
      }
    });
    $("office-target").addEventListener("click", function (event) {
      var button = event.target.closest ? event.target.closest("button[data-target]") : null;
      if (!button) return;
      var target = button.getAttribute("data-target");
      state.officeTarget = target === "pickle" || target === "gemini" || target === "all" ? target : "muse";
      markPressed($("office-target"), button, null);
      updateOfficePlaceholder();
    });

    var tabs = document.querySelectorAll(".tab");
    for (var i = 0; i < tabs.length; i += 1) {
      tabs[i].addEventListener("click", function (event) {
        switchTab(event.currentTarget.getAttribute("data-tab"));
      });
    }

    $("chat-mode").addEventListener("click", function (event) {
      var button = event.target.closest ? event.target.closest("button[data-mode]") : null;
      if (!button) return;
      state.chatMode = button.getAttribute("data-mode") === "meeting" ? "meeting" : "single";
      updateComposerUI();
    });
    var excludeGeminiButton = $("exclude-gemini");
    if (excludeGeminiButton) {
      excludeGeminiButton.addEventListener("click", function () {
        state.includeGemini = !state.includeGemini;
        saveIncludeGemini();
        updateComposerUI();
      });
    }
    $("meeting-turns").addEventListener("click", function (event) {
      var button = event.target.closest ? event.target.closest("button[data-turns]") : null;
      if (!button) return;
      var turns = Number(button.getAttribute("data-turns"));
      state.meetingTurns = MEETING_TURN_OPTIONS.indexOf(turns) >= 0 ? turns : 4;
      saveMeetingTurns();
      updateComposerUI();
    });
    $("chat-target").addEventListener("click", function (event) {
      var button = event.target.closest ? event.target.closest("button[data-target]") : null;
      if (!button) return;
      var target = button.getAttribute("data-target");
      state.chatTarget =
        target === "muse" || target === "pickle" || target === "gemini" || target === "all" ? target : "all";
      updateComposerUI();
    });

    $("chat-form").addEventListener("submit", sendChatMessage);
    $("chat-input").addEventListener("keydown", function (event) {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        if ($("chat-form").requestSubmit) $("chat-form").requestSubmit();
        else sendChatMessage();
      }
    });

    $("clear-toggle").addEventListener("click", toggleClear);

    $("focus-toggle").addEventListener("click", toggleFocusOnly);

    // 상단 1세트 도구 모음(🖍️ 하이라이트 · 📝 메모) + 블록 선택 확정 바 + 저장된 형광펜 팝업
    var modeHl = $("mode-highlight");
    if (modeHl) modeHl.addEventListener("click", function () {
      setAnnotMode("highlight");
    });
    var modeMemo = $("mode-memo");
    if (modeMemo) modeMemo.addEventListener("click", function () {
      setAnnotMode("memo");
    });
    var hlApply = $("hl-apply");
    if (hlApply) hlApply.addEventListener("click", applyHighlightSelection);
    var hlCancel = $("hl-cancel");
    if (hlCancel) hlCancel.addEventListener("click", cancelPendingSelection);
    var memoInput = $("memo-input");
    if (memoInput) {
      memoInput.addEventListener("input", function () {
        var len = String(memoInput.value || "").length;
        var count = $("memo-count");
        if (count) count.textContent = len + " / " + MEMO_MAX_CHARS;
        if (state.memoError) {
          state.memoError = "";
          var err = $("memo-bar-error");
          if (err) err.textContent = "";
        }
        if (state.pendingSelection) state.pendingSelection.memo = memoInput.value || "";
      });
    }
    var memoSave = $("memo-save");
    if (memoSave) memoSave.addEventListener("click", applyMemoSelection);
    var memoCancel = $("memo-cancel");
    if (memoCancel) memoCancel.addEventListener("click", cancelPendingSelection);
    var annMemoInput = $("ann-modal-memo");
    if (annMemoInput) {
      annMemoInput.addEventListener("input", function () {
        var len = String(annMemoInput.value || "").length;
        var count = $("ann-modal-count");
        if (count) count.textContent = len + " / " + MEMO_MAX_CHARS;
      });
    }
    var annSave = $("ann-modal-save");
    if (annSave) annSave.addEventListener("click", saveAnnotationModal);
    var annCancel = $("ann-modal-cancel");
    if (annCancel) annCancel.addEventListener("click", closeAnnotationModal);
    var annDelete = $("ann-modal-delete");
    if (annDelete) annDelete.addEventListener("click", deleteAnnotationModal);
    var annModal = $("ann-modal");
    if (annModal) {
      annModal.addEventListener("click", function (event) {
        if (event && event.target === annModal) closeAnnotationModal();
      });
    }
    document.addEventListener("selectionchange", function () {
      if (!state.session) return;
      captureSelectionFromWindow();
    });
    document.addEventListener("mouseup", function () {
      if (!state.session) return;
      captureSelectionFromWindow();
    });
    document.addEventListener("touchend", function () {
      if (!state.session) return;
      captureSelectionFromWindow();
    });
    document.addEventListener("keydown", function (event) {
      if (!event || event.key !== "Escape") return;
      var branchModal = $("branch-modal");
      if (branchModal && !branchModal.hidden) {
        closeBranchModal();
        return;
      }
      if (state.annModal) {
        closeAnnotationModal();
        return;
      }
      if (state.pendingSelection) {
        cancelPendingSelection();
        return;
      }
      if (state.annotMode) setAnnotMode(null);
    });

    // ↗️ 선택 모드 → 새 방으로 복사 모달
    var modeSelect = $("mode-select");
    if (modeSelect) {
      modeSelect.addEventListener("click", function () {
        setAnnotMode("select");
      });
    }
    var selectCopy = $("select-copy");
    if (selectCopy) selectCopy.addEventListener("click", openBranchModal);
    var selectCancel = $("select-cancel");
    if (selectCancel) selectCancel.addEventListener("click", cancelSelectMode);
    var branchCreate = $("branch-create");
    if (branchCreate) branchCreate.addEventListener("click", createBranchFromModal);
    var branchCancel = $("branch-cancel");
    if (branchCancel) branchCancel.addEventListener("click", closeBranchModal);
    var branchNameInput = $("branch-name-input");
    if (branchNameInput) {
      branchNameInput.addEventListener("keydown", function (event) {
        if (event.key === "Enter") {
          event.preventDefault();
          createBranchFromModal();
        } else if (event.key === "Escape") {
          closeBranchModal();
        }
      });
    }
    var branchModal = $("branch-modal");
    if (branchModal) {
      branchModal.addEventListener("click", function (event) {
        if (event && event.target === branchModal) closeBranchModal();
      });
    }

    $("md-copy").addEventListener("click", copyMarkdown);
    $("md-close").addEventListener("click", closeMdModal);
    var mdModal = $("md-modal");
    if (mdModal) {
      mdModal.addEventListener("click", function (event) {
        if (event && event.target === mdModal) closeMdModal();
      });
    }

    $("room-create").addEventListener("click", createRoomFromModal);
    $("room-cancel").addEventListener("click", closeRoomModal);
    $("room-name-input").addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        createRoomFromModal();
      } else if (event.key === "Escape") {
        closeRoomModal();
      }
    });
    var roomModal = $("room-modal");
    if (roomModal) {
      roomModal.addEventListener("click", function (event) {
        if (event && event.target === roomModal) closeRoomModal();
      });
    }

    $("prompt-input").addEventListener("input", function () {
      updatePromptCount();
      updatePromptButtons();
      setPromptFeedback("", "");
    });
    $("prompt-save").addEventListener("click", savePromptSettings);
    $("prompt-reset").addEventListener("click", resetPromptSettings);

    document.addEventListener("visibilitychange", function () {
      if (document.hidden || !state.session) return;
      if (state.tab === "chat") {
        loadFeed();
        loadAnnotations();
      } else if (state.tab === "office") syncOfficeReplies();
    });
  }

  function init() {
    bindControls();
    loadMeetingTurns();
    loadOfficeQuestions();
    var session = loadSession();
    // 방법 A(0원): 마지막으로 서버에서 받아 캐시해 둔 피드를 먼저 불러와 그린다.
    // (서버 피드가 비어 있어도 대화가 화면에서 사라지지 않는다. 로그아웃/401이면 위에서 캐시가 지워져 있다.)
    state.feedItems = loadFeedCache();
    state.annotations = loadAnnotationsCache();
    state.currentRoomId = loadCurrentRoomId();
    state.clearedId = null;
    updateComposerUI();
    updateOfficePlaceholder();
    updateClearButton();
    updatePromptCount();
    updatePromptButtons();
    closeBranchModal();
    hideChatToast();
    renderRoomBar();
    renderOfficeList();
    renderChat();
    updateAnnotToolbar();
    updateAnnotBars();

    initGoogle();

    if (session) {
      enterApp(session);
    } else {
      clearSession();
      showLogin("");
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
