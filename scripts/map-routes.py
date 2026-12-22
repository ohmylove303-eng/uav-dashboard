"""Rebuild the GitHub dependency map from HTTP literals and FastAPI decorators."""
import argparse
import ast
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
DOC = ROOT / "project_docs" / "connections.md"
BACKEND = ROOT / "backend/main.py"
NAMES = {
    "/api/building-height": "건축물대장 높이", "/api/building-footprint": "건물 윤곽",
    "/api/weather": "지상 관측", "/api/road-width": "도로 폭", "/api/canyon-width": "건물 간 이격폭",
    "/api/evaluate": "지점 판정", "/api/corridor-analysis": "경로 모의 분석",
}


def connections():
    routes = {}
    for fn in ast.walk(ast.parse(BACKEND.read_text())):
        if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        for d in fn.decorator_list:
            if not isinstance(d, ast.Call) or not isinstance(d.func, ast.Attribute) or d.func.attr not in ("get", "post"):
                continue
            if not d.args or not isinstance(d.args[0], ast.Constant):
                continue
            path = d.args[0].value
            if path in NAMES:
                routes[path] = dict(name=NAMES[path], path=path, method=d.func.attr.upper(),
                                    fn=fn.name, line=fn.lineno, callers={})
    if routes.keys() != NAMES.keys():
        raise ValueError(f"Missing FastAPI routes: {NAMES.keys() - routes.keys()}")
    for client, files in {
        "지도": [ROOT / "pages/index.html", *sorted((ROOT / "pages/js").glob("*.js"))],
        "대시보드": sorted((ROOT / "frontend/src").rglob("*.js*")),
    }.items():
        for file in files:
            for number, line in enumerate(file.read_text().splitlines(), 1):
                for path in re.findall(r"""['"`](/api/[-a-z0-9/]+)""", line):
                    if path in ("/api/vworld-wms", "/api/building-footprint/cache"):
                        continue  # Pages proxy or write guard, neither is a public flight data path.
                    if path not in routes:
                        raise ValueError(f"Unmapped URL {file.name}:{number} {path}")
                    routes[path]["callers"].setdefault(client, []).append(f"{file.relative_to(ROOT)}#L{number}")
    for route in routes.values():
        if not route["callers"]:
            raise ValueError(f"No caller for {route['path']}")
    return [routes[path] for path in NAMES]


def render(rows):
    intro = """# 지도와 판정 서버의 연결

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
| --- | --- | --- | --- |"""
    lines = [intro]
    for r in rows:
        cells = [r["name"]]
        for client in ("지도", "대시보드"):
            links = r["callers"].get(client, [])
            cells.append(" · ".join(f"[{i.split('/')[-1].replace('#L', ' ')}](../{i})" for i in links) or "—")
        cells.append(f"[`{r['method']} {r['path']}`](../backend/main.py#L{r['line']}) · `{r['fn']}`")
        lines.append("| " + " | ".join(cells) + " |")
    lines.append("""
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
""")
    return "\n".join(lines)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    rows = connections()
    if args.json:
        print(json.dumps(rows, ensure_ascii=False, indent=2))
    elif args.check:
        if DOC.read_text() != render(rows):
            raise SystemExit("Regenerate project_docs/connections.md with python3 scripts/map-routes.py")
    else:
        DOC.write_text(render(rows))
