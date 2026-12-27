// AI 비서실 대시보드 설정 (PUBLIC 저장소 — 비밀값 절대 금지)
//
// 1) GOOGLE_CLIENT_ID: Google Cloud Console > API 및 서비스 > 사용자 인증 정보 >
//    OAuth 2.0 클라이언트 ID (웹 애플리케이션). 여기에는 공개 클라이언트 ID만 적는다.
// 2) RELAY_URL: Render에 배포한 ai-office-relay 웹 서비스 주소 (끝에 / 없이)
//
// 아래 두 placeholder를 실제 값으로 바꾼 뒤 커밋하세요. 비밀 키(RELAY_SHARED_KEY 등)는
// 이 파일을 포함해 프론트엔드 어디에도 넣지 않습니다.
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "608715563376-5h278qcsg5pcrdskno8q9qkei7g4oftr.apps.googleusercontent.com",
  RELAY_URL: "https://ai-office-relay-fsej.onrender.com",
};
