/* AI 비서실 대시보드 (정적 웹앱)
 * - 비밀값 없음: config.js의 공개 값(GOOGLE_CLIENT_ID, RELAY_URL)만 사용한다.
 * - 세션 토큰은 localStorage에 저장한다. (서버가 발급한 만료시각까지 최대 30일 유지, 로그아웃/401 시 삭제)
 * - 예전 버전이 sessionStorage에 남긴 세션은 첫 로드 때 1회 localStorage로 옮긴다.
 * - API 호출이 401이면 자동 로그아웃 화면으로 복귀한다.
 * - 방법 A(추가 비용 0원): /api/agent-chat/feed 응답을 localStorage(FEED_CACHE_KEY)에 id 기준으로 병합·캐시한다.
 *   서버 재배포로 피드가 비어도 캐시된 대화가 화면에 그대로 유지된다.
 */
(function () {
  "use strict";

  var CONFIG = window.AI_OFFICE_CONFIG || {};
  var GOOGLE_CLIENT_ID = String(CONFIG.GOOGLE_CLIENT_ID || "").trim();
  var RELAY_URL = String(CONFIG.RELAY_URL || "").trim().replace(/\/+$/, "");

  var SESSION_KEY = "aiOffice.session";
  var SESSION_FALLBACK_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 서버가 expires_in을 안 주면 30일로 간주
  var FEED_CACHE_KEY = "aiOffice.feedCache"; // localStorage: 피드 자동 캐시(방법 A · 0원)
  var FEED_CACHE_LIMIT = 100; // 캐시·병합 후 최대 보관 건수(서버 피드 limit=100과 동일)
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
    renderOfficeList();
    renderChat();
    updatePromptCount();
    updatePromptButtons();
    startTimers();
    loadFeed();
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
      renderChat();
      loadFeed();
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
      var data = await api("/api/agent-chat/feed?limit=100");
      var serverItems = data && Array.isArray(data.items) ? data.items : [];
      // 방법 A(0원): 서버 피드가 Render 재배포 등으로 비어 있거나 일시적으로 0건을 내려줘도
      // localStorage 캐시(및 이미 표시 중인 대화)와 id 기준으로 병합해 캐시된 대화를 그대로 유지한다.
      // 같은 id는 서버 응답이 우선(답변 도착·상태 갱신 반영), created_at 오름차순·최대 100건.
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
      var body = { message: text, source: entry.source, meeting_turns: 1 };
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
    var wrap = create("div", "msg msg--agent");
    var row = create("div", "msg-row");
    row.append(create("div", "avatar avatar--" + agent.key, agent.avatar));

    var body = create("div", "msg-body");
    var meta = create("div", "msg-meta");
    meta.append(create("span", "msg-name", agent.name));
    if (item.meeting_id) meta.append(create("span", "turn-badge", turnBadge(item)));
    meta.append(create("time", "msg-time", formatTime(item.replied_at || item.created_at)));
    body.append(meta);
    body.append(create("div", "bubble bubble--" + agent.key, item.reply || ""));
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

  function updateChatStatus() {
    var items = state.feedItems;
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

  function renderChat() {
    var container = $("chat-messages");
    var wasNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
    var firstRender = !container.dataset.rendered;

    var items = state.feedItems.slice();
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

    container.textContent = "";
    container.hidden = items.length === 0;
    $("chat-empty").hidden = items.length > 0;

    for (var j = 0; j < items.length; j += 1) {
      var item = items[j];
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

    updateChatStatus();
    updateClearButton();
    container.dataset.rendered = "1";
    if (items.length && (wasNearBottom || firstRender)) {
      container.scrollTop = container.scrollHeight;
    }
  }

  function updateClearButton() {
    var button = $("clear-toggle");
    var active = Boolean(state.clearedId);
    button.textContent = active ? "↩️ 되돌리기" : "🧹 정리";
    button.setAttribute("aria-pressed", active ? "true" : "false");
    $("clear-note").hidden = !active;
    button.disabled = !active && state.feedItems.length === 0;
  }

  function toggleClear() {
    // 화면 표시에서만 동작한다. 서버 데이터는 건드리지 않는다.
    if (state.clearedId) {
      state.clearedId = null;
    } else {
      var last = state.feedItems.length ? state.feedItems[state.feedItems.length - 1] : null;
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
      if (!document.hidden) loadFeed(); // 28초마다 피드 동기화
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

    $("prompt-input").addEventListener("input", function () {
      updatePromptCount();
      updatePromptButtons();
      setPromptFeedback("", "");
    });
    $("prompt-save").addEventListener("click", savePromptSettings);
    $("prompt-reset").addEventListener("click", resetPromptSettings);

    document.addEventListener("visibilitychange", function () {
      if (document.hidden || !state.session) return;
      if (state.tab === "chat") loadFeed();
      else if (state.tab === "office") syncOfficeReplies();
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
    state.clearedId = null;
    updateComposerUI();
    updateOfficePlaceholder();
    updateClearButton();
    updatePromptCount();
    updatePromptButtons();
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
