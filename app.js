/* AI 비서실 대시보드 (정적 웹앱)
 * - 비밀값 없음: config.js의 공개 값(GOOGLE_CLIENT_ID, RELAY_URL)만 사용한다.
 * - 세션 토큰은 localStorage에 저장한다. (서버가 발급한 만료시각까지 최대 30일 유지, 로그아웃/401 시 삭제)
 * - 예전 버전이 sessionStorage에 남긴 세션은 첫 로드 때 1회 localStorage로 옮긴다.
 * - API 호출이 401이면 자동 로그아웃 화면으로 복귀한다.
 * - 방법 A(추가 비용 0원): /api/agent-chat/feed 응답을 localStorage(FEED_CACHE_KEY)에 id 기준으로 병합·캐시한다.
 *   서버 재배포로 피드가 비어도 캐시된 대화가 화면에 그대로 유지된다.
 * - 다중 회의방(/api/rooms): 상단 칩 바에서 방 전환·생성·삭제, 메시지는 현재 방의 room_id로 전송한다.
 * - 하이라이트·태그·메모(/api/annotations): localStorage(ANNOTATIONS_KEY) 캐시와 서버를 updated_at 최신 우선으로 병합한다.
 *   로컬 캐시가 서버보다 새로우면 /api/admin/import-annotations로 서버에 되돌려 복원한다.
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
  var ANNOTATIONS_KEY = "aiOffice.annotations"; // localStorage: 하이라이트·태그·메모 캐시(서버와 병합)
  var CURRENT_ROOM_KEY = "aiOffice.currentRoom"; // 마지막으로 보던 회의방 id
  var MEMO_MAX_CHARS = 500; // 서버와 동일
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
    annotations: {}, // item_id -> { item_id, highlighted, tag, memo, updated_at }
    annotationSeq: {}, // item_id -> number (늦게 도착한 응답이 최신 상태를 덮지 않게)
    annotationsLoaded: false,
    focusOnly: false, // 🖍️ 모아 보기 필터
    memoEditing: null, // 인라인 메모 입력창이 열린 item_id
    memoDrafts: {}, // item_id -> 입력 중인 메모
    memoTextarea: null, // 열려 있는 메모 입력창 참조(포커스용)
    memoCounter: null, // 열려 있는 메모 글자 수 표시 참조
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

  function normalizeAnnotation(itemId, raw) {
    if (!itemId || typeof itemId !== "string") return null;
    if (!raw || typeof raw !== "object") return null;
    var memo = raw.memo === undefined || raw.memo === null ? "" : String(raw.memo);
    if (memo.length > MEMO_MAX_CHARS) memo = memo.slice(0, MEMO_MAX_CHARS);
    memo = trimText(memo);
    var updated = typeof raw.updated_at === "string" && raw.updated_at ? raw.updated_at : "1970-01-01T00:00:00.000Z";
    return {
      item_id: itemId,
      highlighted: Boolean(raw.highlighted),
      tag: isValidTag(raw.tag) ? raw.tag : null,
      memo: memo,
      updated_at: updated,
    };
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
    Object.keys(raw).forEach(function (key) {
      var entry = raw[key];
      var itemId = entry && typeof entry.item_id === "string" && entry.item_id ? entry.item_id : key;
      var ann = normalizeAnnotation(itemId, entry);
      if (ann && !annotationIsEmpty(ann)) out[itemId] = ann;
    });
    return out;
  }

  // 두 annotation 맵을 updated_at 최신 우선으로 병합한다(같으면 incoming 우선).
  function mergeAnnotations(base, incoming) {
    var merged = {};
    Object.keys(base || {}).forEach(function (id) {
      merged[id] = base[id];
    });
    Object.keys(incoming || {}).forEach(function (id) {
      var next = normalizeAnnotation(id, incoming[id]);
      if (!next || annotationIsEmpty(next)) return;
      var prev = merged[id];
      if (!prev || annotationTime(next) >= annotationTime(prev)) merged[id] = next;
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
    state.memoEditing = null;
    state.memoDrafts = {};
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
    state.memoEditing = null;
    state.memoDrafts = {};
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
    state.memoEditing = null;
    state.memoDrafts = {};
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
    state.feedItems.forEach(function (item) {
      var itemRoom = item.room_id || "general";
      if (itemRoom === roomId) {
        delete state.annotations[item.id];
        if (state.memoEditing === item.id) state.memoEditing = null;
        delete state.memoDrafts[item.id];
      } else {
        remaining.push(item);
      }
    });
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

  /* ------------------------------------------------------------ 하이라이트·태그·메모 */

  function annotationFor(itemId) {
    var ann = state.annotations[itemId];
    return ann && !annotationIsEmpty(ann) ? ann : null;
  }

  function hasAnnotation(itemId) {
    return Boolean(annotationFor(itemId));
  }

  function applyLocalAnnotation(itemId, next) {
    if (annotationIsEmpty(next)) delete state.annotations[itemId];
    else state.annotations[itemId] = next;
    saveAnnotationsCache(state.annotations);
    renderChat();
  }

  async function pushAnnotation(itemId) {
    if (!state.session) return;
    var ann = state.annotations[itemId];
    var seq = (state.annotationSeq[itemId] || 0) + 1;
    state.annotationSeq[itemId] = seq;
    try {
      if (!ann || annotationIsEmpty(ann)) {
        await api("/api/annotations/" + encodeURIComponent(itemId), { method: "DELETE" });
        return;
      }
      var data = await api("/api/annotations/" + encodeURIComponent(itemId), {
        method: "PUT",
        body: { highlighted: Boolean(ann.highlighted), tag: ann.tag || null, memo: ann.memo || "" },
      });
      if (state.annotationSeq[itemId] !== seq) return;
      if (data && data.deleted) {
        delete state.annotations[itemId];
      } else if (data && data.annotation) {
        var saved = normalizeAnnotation(itemId, data.annotation);
        if (saved && !annotationIsEmpty(saved)) state.annotations[itemId] = saved;
      }
      saveAnnotationsCache(state.annotations);
      renderChat();
    } catch (err) {
      /* 오프라인·서버 오류(404 포함): 로컬 캐시에 남겨 두고 다음 동기화 때 서버로 복원한다. */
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

  function toggleHighlight(itemId) {
    var current = annotationFor(itemId);
    var next = normalizeAnnotation(itemId, {
      highlighted: current ? !current.highlighted : true,
      tag: current ? current.tag : null,
      memo: current ? current.memo : "",
      updated_at: new Date().toISOString(),
    });
    applyLocalAnnotation(itemId, next);
    pushAnnotation(itemId);
  }

  function setAnnotationTag(itemId, tag) {
    var current =
      annotationFor(itemId) || normalizeAnnotation(itemId, { highlighted: true, updated_at: new Date().toISOString() });
    var next = normalizeAnnotation(itemId, {
      highlighted: current.highlighted,
      tag: current.tag === tag ? null : tag,
      memo: current.memo,
      updated_at: new Date().toISOString(),
    });
    applyLocalAnnotation(itemId, next);
    pushAnnotation(itemId);
  }

  function openMemoEditor(itemId) {
    var current = annotationFor(itemId);
    state.memoEditing = itemId;
    state.memoDrafts[itemId] = current ? current.memo || "" : "";
    renderChat();
  }

  function closeMemoEditor(itemId) {
    if (state.memoEditing === itemId) state.memoEditing = null;
    delete state.memoDrafts[itemId];
    renderChat();
  }

  function saveMemo(itemId) {
    var draft = state.memoDrafts[itemId] === undefined ? "" : state.memoDrafts[itemId];
    var current = annotationFor(itemId);
    var next = normalizeAnnotation(itemId, {
      highlighted: current ? current.highlighted : false,
      tag: current ? current.tag : null,
      memo: draft,
      updated_at: new Date().toISOString(),
    });
    state.memoEditing = null;
    delete state.memoDrafts[itemId];
    applyLocalAnnotation(itemId, next);
    pushAnnotation(itemId);
  }

  function deleteMemo(itemId) {
    var current = annotationFor(itemId);
    if (!current) {
      closeMemoEditor(itemId);
      return;
    }
    var next = normalizeAnnotation(itemId, {
      highlighted: current.highlighted,
      tag: current.tag,
      memo: "",
      updated_at: new Date().toISOString(),
    });
    state.memoEditing = null;
    delete state.memoDrafts[itemId];
    applyLocalAnnotation(itemId, next);
    pushAnnotation(itemId);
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

  function renderMyBubble(item, displayText) {
    var wrap = create("div", "msg msg--me");
    var meta = create("div", "msg-meta");
    meta.append(create("span", "msg-name", "나"));
    if (item.meeting_id) meta.append(create("span", "turn-badge", turnBadge(item)));
    meta.append(create("time", "msg-time", formatTime(item.created_at)));
    wrap.append(meta);

    var row = create("div", "msg-row");
    row.append(create("div", "bubble bubble--me", displayText));
    row.append(create("div", "avatar avatar--me", "🙋"));
    wrap.append(row);
    return wrap;
  }

  function renderAgentBubble(item) {
    var agent = agentFor(item.source);
    var ann = annotationFor(item.id);
    var highlighted = Boolean(ann && ann.highlighted);
    var hasMemo = Boolean(ann && ann.memo);
    var memoOpen = state.memoEditing === item.id;
    var wrap = create("div", "msg msg--agent");
    var row = create("div", "msg-row");
    row.append(create("div", "avatar avatar--" + agent.key, agent.avatar));

    var body = create("div", "msg-body");
    var meta = create("div", "msg-meta");
    meta.append(create("span", "msg-name", agent.name));
    if (item.meeting_id) meta.append(create("span", "turn-badge", turnBadge(item)));
    meta.append(create("time", "msg-time", formatTime(item.replied_at || item.created_at)));
    body.append(meta);
    body.append(create("div", "bubble bubble--" + agent.key + (highlighted ? " is-highlighted" : ""), item.reply || ""));

    // 컴팩트 액션 줄: 🖍️ 하이라이트 토글 · 📝 메모 토글
    var actions = create("div", "annot-actions");
    var hlButton = create("button", "annot-btn" + (highlighted ? " is-on" : ""), "🖍️ 하이라이트");
    hlButton.type = "button";
    hlButton.setAttribute("aria-pressed", highlighted ? "true" : "false");
    hlButton.setAttribute("data-annot-highlight", item.id);
    hlButton.addEventListener("click", function () {
      toggleHighlight(item.id);
    });
    actions.append(hlButton);

    var memoButton = create("button", "annot-btn" + (hasMemo || memoOpen ? " is-on" : ""), "📝 메모");
    memoButton.type = "button";
    memoButton.setAttribute("aria-pressed", hasMemo || memoOpen ? "true" : "false");
    memoButton.setAttribute("data-annot-memo", item.id);
    memoButton.addEventListener("click", function () {
      if (memoOpen) closeMemoEditor(item.id);
      else openMemoEditor(item.id);
    });
    actions.append(memoButton);
    body.append(actions);

    if (highlighted) {
      var tags = create("div", "annot-tags");
      ANNOTATION_TAGS.forEach(function (entry) {
        var chip = create("button", "tag-chip tag-chip--" + entry.key, entry.label);
        chip.type = "button";
        var pressed = Boolean(ann && ann.tag === entry.key);
        chip.setAttribute("aria-pressed", pressed ? "true" : "false");
        chip.setAttribute("data-annot-tag", entry.key);
        chip.addEventListener("click", function () {
          setAnnotationTag(item.id, entry.key);
        });
        tags.append(chip);
      });
      body.append(tags);
    }

    if (memoOpen) {
      var editor = create("div", "memo-editor");
      var textarea = create("textarea", "text-input memo-input");
      textarea.value = state.memoDrafts[item.id] !== undefined ? state.memoDrafts[item.id] : (ann && ann.memo) || "";
      textarea.setAttribute("maxlength", String(MEMO_MAX_CHARS));
      textarea.setAttribute("data-memo-input", item.id);
      textarea.setAttribute("placeholder", "이 말풍선에 남길 메모 (최대 500자)");
      textarea.setAttribute("aria-label", agent.name + " 답변 메모");
      textarea.addEventListener("input", function () {
        state.memoDrafts[item.id] = textarea.value;
        if (state.memoCounter) {
          state.memoCounter.textContent = String(textarea.value || "").length + " / " + MEMO_MAX_CHARS;
        }
      });
      state.memoTextarea = textarea;
      editor.append(textarea);
      var editorActions = create("div", "memo-editor-actions");
      var save = create("button", "memo-save", "저장");
      save.type = "button";
      save.setAttribute("data-memo-save", item.id);
      save.addEventListener("click", function () {
        saveMemo(item.id);
      });
      editorActions.append(save);
      var cancel = create("button", "memo-cancel", "취소");
      cancel.type = "button";
      cancel.setAttribute("data-memo-cancel", item.id);
      cancel.addEventListener("click", function () {
        closeMemoEditor(item.id);
      });
      editorActions.append(cancel);
      if (hasMemo) {
        var removeMemo = create("button", "memo-delete", "삭제");
        removeMemo.type = "button";
        removeMemo.setAttribute("data-memo-delete", item.id);
        removeMemo.addEventListener("click", function () {
          deleteMemo(item.id);
        });
        editorActions.append(removeMemo);
      }
      var counter = create("span", "memo-count", "");
      counter.setAttribute("data-memo-count", item.id);
      counter.textContent = String(textarea.value || "").length + " / " + MEMO_MAX_CHARS;
      state.memoCounter = counter;
      editorActions.append(counter);
      editor.append(editorActions);
      body.append(editor);
    } else if (hasMemo) {
      var memoCard = create("div", "memo-card");
      memoCard.setAttribute("data-memo-card", item.id);
      memoCard.append(create("span", "memo-card-label", "📝 내 메모"));
      memoCard.append(create("span", "memo-card-text", ann.memo));
      body.append(memoCard);
    }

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
    if (item.error) {
      var wrap = create("p", "pending-line " + alignClass + " pending-line--error");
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
    return create("p", "pending-line " + alignClass, "⏳ 다음 답변을 기다려요");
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

  function annotatedBubbleCount(items) {
    var count = 0;
    (items || []).forEach(function (item) {
      if (item.status === "done" && item.reply && hasAnnotation(item.id)) count += 1;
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

    var roomItems = visibleRoomItems();
    var annotatedCount = annotatedBubbleCount(roomItems);
    var items = roomItems;
    if (state.focusOnly) {
      items = roomItems.filter(function (item) {
        return item.status === "done" && Boolean(item.reply) && hasAnnotation(item.id);
      });
    }

    container.textContent = "";
    state.memoTextarea = null;
    state.memoCounter = null;
    container.hidden = items.length === 0;
    var empty = $("chat-empty");
    if (empty) {
      empty.hidden = items.length > 0;
      if (state.focusOnly) empty.textContent = "🖍️ 모아 보기에 표시할 하이라이트·메모가 없어요.";
      else empty.textContent = "아직 대화가 없어요. 아래에서 첫 질문이나 회의를 시작해 보세요.";
    }

    for (var j = 0; j < items.length; j += 1) {
      var item = items[j];
      if (state.focusOnly) {
        container.append(renderAgentBubble(item)); // 모아 보기: 하이라이트·메모가 달린 AI 말풍선만
        continue;
      }
      if (item.meeting_id) {
        var firstTurn = Number(item.turn_index) === 1;
        if (firstTurn) {
          container.append(renderMyBubble(item, stripMeetingHeader(item.topic || item.message || "")));
        } else {
          container.append(renderRelayBadge(item)); // 2턴 이후 중계문은 가운데 한 줄 배지로 접어 표시(펼치기 없음)
        }
        if (item.status === "done" && item.reply) container.append(renderAgentBubble(item));
        else container.append(pendingLineFor(item, firstTurn ? "pending-line--right" : "pending-line--center"));
      } else {
        container.append(renderMyBubble(item, stripMeetingHeader(item.message || "")));
        if (item.status === "done" && item.reply) container.append(renderAgentBubble(item));
        else container.append(pendingLineFor(item, "pending-line--right"));
      }
    }

    updateFocusButton(annotatedCount);
    updateChatStatus(roomItems);
    updateClearButton();
    container.dataset.rendered = "1";
    if (items.length && (wasNearBottom || firstRender)) {
      container.scrollTop = container.scrollHeight;
    }
    if (state.memoEditing && state.memoTextarea && state.memoTextarea.focus) {
      try {
        state.memoTextarea.focus();
      } catch (err) {
        /* ignore */
      }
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

  function buildMarkdown() {
    var room = currentRoom();
    var roomItems = visibleRoomItems();
    var lines = [];
    lines.push("# 🏢 AI 비서실 · " + room.name + (state.focusOnly ? " (모아 보기)" : ""));
    lines.push("");
    lines.push("_내보낸 시각: " + formatDateTime(new Date().toISOString()) + "_");
    lines.push("");
    var count = 0;
    for (var i = 0; i < roomItems.length; i += 1) {
      var item = roomItems[i];
      var ann = annotationFor(item.id);
      var hasReply = item.status === "done" && Boolean(item.reply);
      if (state.focusOnly && !(hasReply && ann)) continue;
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
        if (ann && ann.highlighted) {
          var tagText = annotationTagLabel(ann.tag);
          lines.push("🖍️ **하이라이트**" + (tagText ? " · " + tagText : ""));
          lines.push("");
        } else if (ann && ann.tag) {
          lines.push("🏷️ " + annotationTagLabel(ann.tag));
          lines.push("");
        }
        lines.push(item.reply || "");
        lines.push("");
        if (ann && ann.memo) {
          lines.push("> 📝 **메모:** " + String(ann.memo).replace(/\n/g, "\n> "));
          lines.push("");
        }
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
    renderRoomBar();
    renderOfficeList();
    renderChat();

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
