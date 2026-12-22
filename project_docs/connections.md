# 지도와 판정 서버의 연결

[프로젝트 개요](../README.md) · [지도 요청 처리](../pages/adapter-contract.js) · [서버 판정](../backend/main.py) · [자동 검사](../.github/workflows/ci.yml)

지도와 한국어 대시보드는 같은 FastAPI 서버를 사용합니다. 화살표는 코드에서 찾은 호출 방향입니다. 실제 외부 기관의 응답 여부는 배포 후 별도로 확인합니다.

```mermaid
flowchart LR
    P[Cloudflare 지도] --> F[Pages Functions]
    P -.->|지정 미리보기 주소| WEB[브이월드 3D]
    P -.->|3D 엔진을 쓸 수 없을 때| ALT[항공영상과 검증된 건물 윤곽·높이]
    P -.->|표시 전용| O[OpenFreeMap 도로·지명·경계·보행로]
    D[한국어 대시보드] --> API[Render FastAPI]
    F --> API
    API --> B[건물 선택]
    B --> V[브이월드 건물 윤곽]
    B --> M[건축물대장 표제부]
    API --> W[건물 간 이격폭]
    W --> BR[인증된 GIS 중계 서버]
    BR --> V
    BR --> R[브이월드 도로 형상]
    API --> K[기상청 지상 관측]
    API -.->|관측소 참고값| U[기상청 레윈존데와 연직바람]
    U --> L[기상청 WIS2 관측소 목록]
    API --> E[지점 판정]
    E --> B
    E --> W
    E --> K
    E --> Q{같은 선택 지점의 근거 충족}
    Q -->|예| G[GO · RESTRICT · NO_GO]
    Q -->|아니요| H[HOLD]
    API --> S[추정 높이 기반 경로 모의 분석]
    S --> H
```

## 화면별 호출 위치

| 기능 | 지도 | 대시보드 | 서버 처리 함수 |
| --- | --- | --- | --- |
| 건축물대장 높이 | [index.html 8128](../pages/index.html#L8128) · [app-buildings.js 19](../pages/js/app-buildings.js#L19) | [App.jsx 188](../frontend/src/App.jsx#L188) | [`GET /api/building-height`](../backend/main.py#L3909) · `get_building_height` |
| 건물 윤곽 | [index.html 8129](../pages/index.html#L8129) | — | [`GET /api/building-footprint`](../backend/main.py#L3950) · `get_building_footprint` |
| 지상 관측 | [app-services.js 95](../pages/js/app-services.js#L95) | [App.jsx 165](../frontend/src/App.jsx#L165) | [`GET /api/weather`](../backend/main.py#L3303) · `get_weather_api` |
| 도로 폭 | [index.html 8124](../pages/index.html#L8124) | — | [`GET /api/road-width`](../backend/main.py#L3256) · `get_road_width_api` |
| 건물 간 이격폭 | [index.html 8125](../pages/index.html#L8125) | — | [`GET /api/canyon-width`](../backend/main.py#L3267) · `get_canyon_width_api` |
| 지점 판정 | [index.html 7251](../pages/index.html#L7251) · [app-services.js 103](../pages/js/app-services.js#L103) | [App.jsx 218](../frontend/src/App.jsx#L218) | [`POST /api/evaluate`](../backend/main.py#L3354) · `evaluate_flight` |
| 경로 모의 분석 | — | [CorridorSimulation.jsx 90](../frontend/src/components/CorridorSimulation.jsx#L90) | [`POST /api/corridor-analysis`](../backend/main.py#L3663) · `analyze_corridor` |

## 구현과 검증

- [지도 표시](../pages/js/app-utils.js)는 [OpenFreeMap](https://openfreemap.org/quick_start/)의 도로·지명·경계·보행로를 참고용으로 그립니다. OpenStreetMap 자료는 판정에 사용하지 않습니다. 대장을 대조한 선택 건물의 명칭과 높이는 별도로 표시합니다.
- 도로 폭과 건물 사이의 이격폭을 구분합니다. 같은 건물과 맞은편 건물, 사이를 가로지르는 도로의 형상이 모두 확인돼야 이격폭을 씁니다.
- [지도 판정](../pages/js/app-utils.js)은 서버의 `ready`, 선택 ID, 판정 ID, 개별 근거를 대조합니다. `RESTRICT`와 `NO_GO`도 판정 결과로 표시합니다. [경로 추천](../pages/js/app-corridor.js)은 모든 표본이 확인된 저위험 GO 경로에 한합니다.
- [대시보드 경로](../frontend/src/status.js)는 추정 높이가 쓰이면 모의 결과를 분리하고 추천 고도와 우회 경로를 숨깁니다.
- ASOS 시간자료에 돌풍이 누락되면 참고 관측만 표시합니다. 서버 비밀키와 개인 설정은 브라우저용 산출물에서 제외합니다. [기상청 시간자료 규격](https://apihub.kma.go.kr/apiList.do?apiSeq=2)
- [기상청 연직바람 품질 기준](https://apihub.kma.go.kr/getAttachFile.do?fileName=kma_wpf_file_format.pdf)에 따라 QC가 1인 자료만 사용합니다. 관측소 기준 0~200m 자료는 관측 시각과 함께 표시하며 대상 지점의 고도별 풍속으로 환산하지 않습니다.
- [브이월드 3D](../pages/index.html)는 실제 장면 캔버스가 보일 때만 지도를 넘겨받습니다. [미리보기 함수](../pages/functions/%5B%5Bpath%5D%5D.js)는 등록된 시험 주소에서만 3D용 공개 키를 제공합니다. [중계 서버](../cloudflare/official-gis-bridge/src/index.mjs)는 서버 전용 토큰과 선택 지점 및 건물 식별자를 확인합니다.
- 지도 개발 서버는 `cd pages && npm ci && node server.mjs`로 실행합니다. 브라우저에서 `http://127.0.0.1:8000`을 엽니다. 같은 포트를 사용하는 로컬 백엔드가 있다면 `PORT=8001 node server.mjs`로 실행합니다.
- 연결도는 `python3 scripts/map-routes.py`로 갱신합니다. 두 화면의 상대 경로 문자열과 FastAPI의 라우트 선언을 조사합니다. 동적 주소, 외부 Overpass, 비활성 WMS, 캐시 쓰기 차단 규칙은 표에서 제외합니다.
- `python3 scripts/check-pages-contract.py`는 외부 응답을 고정해 실제 FastAPI 판정 응답을 지도 코드에 전달하고, 다른 판정 ID가 섞이면 보류하는지 검사합니다.
