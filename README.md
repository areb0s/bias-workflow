# Bias Workflow

**의도 중심의 발전 가능한 명세 → 실제 병렬 구현 → 독립 검증·성능 비교 → 선택적 통합 → 재검증·채택**을 수행하는 독립 Node.js 워크플로다.

기존 workflow 코드·구조를 재사용하지 않았다. 기존 Pi 설정이나 비활성 확장을 변경·재활성화하지 않는다. 외부 npm 의존성 없이 Node **22.19 이상**에서 실행한다.

## 빠른 확인

```bash
cd bias-workflow
npm test
npm run check
npm run demo
```

데모는 실제로 서로 다른 두 Node 프로세스를 동시에 실행하여 별도 작업 사본을 수정한다. **모델 대신 결정적 구현 드라이버를 사용하므로 LLM의 설계 능력·품질이나 실제 제품의 속도 향상을 입증하지 않는다.** 비용이 드는 모델 호출은 없다.

데모 작업은 입력을 변경하지 않으면서 정수의 중복을 제거하고 최초 등장 순서를 유지하는 함수다. 호스트의 Proxy가 배열 접근 횟수를 측정한다. 이 값은 **알고리즘 작업량 지표**이며 지연시간·처리량이 아니다.

실행 증거는 새 임시 디렉터리에 보존된다. `TMPDIR`가 있으면 그 위치를 사용한다. 출력 위치를 직접 지정할 수도 있다.

```bash
node src/cli.mjs demo --output /existing/parent/new-run
```

`new-run`은 아직 없어야 하며 부모는 존재해야 한다. 기존 디렉터리를 재사용하거나 지우지 않는다.

## 워크플로

```text
명세 vN + 고정 검사·성능 정책
  ├─ 후보 A: 독립 작업 사본 / 별도 프로세스 / 자율 설계·구현
  └─ 후보 B: 독립 작업 사본 / 별도 프로세스 / 자율 설계·구현
                     ↓ 모든 시작된 프로세스 종료 확인
현재 기준선·최초 기준선·후보별 공통 검사 및 독립 평가
                     ↓
필수 조건 PASS + 개선 최소폭 + 허용 퇴행 한도 → 기준 후보 선택
                     ↓ 선택적 통합 드라이버가 있는 경우
다른 PASS 후보의 변경 중 유익한 것만 통합
                     ↓
통합본을 다시 검사·평가 → 기준 후보보다 낫지 않으면 폐기 대신 미채택 보존
                     ↓
채택 사본 + 명세/코드 digest + 평가 근거 기록
                     ↓ 다음 라운드가 남고 진화 드라이버가 있는 경우
상세 명세 개선 제안 → 독립 명세 검토 → 명세 vN+1
```

- 후보 생성은 병렬이다. 성능 측정은 후보 구현이 끝난 뒤 **직렬**로 하여 후보 간 CPU 경쟁을 줄인다.
- 최초 기준선도 현재 명세로 재평가한다. 직전 결과만 비교하여 작은 퇴행이 누적되는 것을 막는 기준선이다.
- 더 나은 결과가 없으면 기존 사본을 유지한다. 변경이나 병합을 강제하지 않는다.
- `pass / fail / unknown`을 구분한다. 근거 누락·버전 불일치·실행 실패를 PASS로 바꾸지 않는다.
- **채택은 run 디렉터리 안의 결과 선택**이다. 사용자의 원본에 덮어쓰기, Git merge/commit/push, 배포를 하지 않는다.

## 실제 Pi 모델 연결

`examples/pi-workflow.json`은 로컬 데모 작업을 Pi 모델들로 실행하는 **편집용 템플릿**이다.

1. `REPLACE_...` 모델 값을 실제 사용할 `provider/model[:thinking]`으로 교체한다.
2. `V2_PI_CLI`에 설치된 Pi의 CLI JavaScript 파일 절대 경로를 지정한다.
3. `checks`, `verifierFiles`, 실행 명령과 예산을 직접 확인한다.
4. 새로운 출력 위치로 실행한다.

```bash
export V2_PI_CLI="/absolute/path/to/pi-coding-agent/dist/bundle/cli.js"
node src/cli.mjs validate --config examples/pi-workflow.json
node src/cli.mjs run --config examples/pi-workflow.json --output /existing/parent/new-model-run
```

PowerShell에서는 `$env:V2_PI_CLI = 'C:\...\dist\bundle\cli.js'`로 설정한다.

**`validate`는 구조 검사만 한다.** 모델 이름의 유효성·인증·명령의 안전성·평가 기준의 타당성을 인증하지 않는다. `run`은 설정한 명령을 실행하고 모델 사용 비용이 발생할 수 있다. 선택한 코드·명세와 모델이 읽은 내용은 설정된 모델 공급자에게 전송될 수 있다.

### Pi 어댑터의 동작

- Pi 1.5.0의 JSON 이벤트 계약을 기준으로 작성했다.
- 역할별 새 프로세스·새 세션을 사용한다. 다른 후보의 구현자 대화나 자기평가 보고서를 평가자에게 전달하지 않는다.
- 구현·통합자는 기본 파일/셸 도구, 평가자는 읽기 도구만 선택한다. 명세 제안·검토는 도구 없이 전달된 자료로 수행한다.
- 중첩 에이전트·MCP 도구는 활성화하지 않는다. 후보는 자신의 세션 안에서 설계·작업 분해를 한다.
- 권한 확장을 끄지 않고, 자동 승인·새 인증 프로필·대체 실행기로 우회하지 않는다.
- `agent_end`나 프로세스 exit 0만으로 성공 처리하지 않는다. `agent_settled`와 완전한 최종 응답을 확인한다.
- 권한 거절·승인 필요·확장 오류·불완전한 JSON·timeout은 차단 사유다. 자동 재시도나 CLI fallback이 없다.

**현재 검증 범위:** 로컬 프로세스 종단간 테스트 및 Pi 이벤트 파서/실행 인자 테스트. 초기 검증은 **49개 테스트 통과**이며 [검증 기록](docs/validation.md)에 증거와 한계를 남겼다. 실제 유료 Pi 모델 세션의 종단간 실행은 아직 검증하지 않았다.

`maxOutputBytes`는 바깥 드라이버의 stdout/stderr 한도다. Pi 어댑터가 별도로 수집하는 내부 JSON 이벤트는 32 MiB 한도를 가지며, 전체 run 디스크 사용량의 hard cap은 아니다.

## 설정의 핵심

전체 실행 예: [`examples/local-demo/workflow.json`](examples/local-demo/workflow.json)

| 설정 | 의미 |
|---|---|
| `source`, `files` | 원본 디렉터리와 복사할 파일/하위 디렉터리의 명시적 허용 목록 |
| `spec.core` | 의도, 필수 요구, 제약. 자동 진화에서 변경 불가 |
| `spec.details` | 코어 안에서 발전시킬 상세 요구. ID와 설명의 목록 |
| `checks` | 호스트가 실행하는 신뢰된 검사 명령, 요구 매핑, 측정값, 검사 파일 pin |
| `objectives` | 우선순위 순 성능 지표·단위·최소 개선폭·최대 허용 퇴행 |
| `candidates` | 독립 구현 드라이버 2–16개 |
| `evaluator` | 새 프로세스로 실행되는 결과 평가 드라이버 |
| `integrator` | 선택 사항. 기준 후보와 다른 PASS 후보를 받아 선택적으로 통합 |
| `evolver`, `specReviewer` | 둘을 함께 설정하면 다음 라운드용 상세 명세 제안·독립 검토 |
| `budget` | 라운드, 후보 동시성, 작업 timeout, 출력량, 측정 반복, 사본 크기 한도 |

모든 명령은 **argv 배열**이며 셸 문자열로 해석하지 않는다. 인자의 `{configDir}`, `{workspace}`, `{artifacts}`만 경로로 치환한다. 자격 증명을 인자나 설정에 넣지 않는다.

원본을 쓰기 대상으로 주지 않는다. 검사 코드·fixture와 실행 설정은 원본 밖에 두고, `verifierFiles`에 검사에 중요한 코드·fixture를 모두 포함한다. 검사에서 import하는 의존 파일도 명시적으로 pin해야 한다.

### 성능 정책

`objectives`는 합산 점수가 아니라 **우선순위 순 비교**다.

1. 모든 필수 검사와 독립 평가가 PASS여야 한다.
2. 모든 지표가 현재 기준선 및 최초 기준선의 허용 퇴행 범위 안이어야 한다.
3. 우선순위 순으로 의미 있는 개선/퇴행을 찾아 비교한다.
4. 기준선이 요구를 위반하는 FAIL이면 요구를 만족하는 후보가 우선하되 성능 한도는 유지한다.
5. 동등한 후보는 설정 순서로 결정한다. 이것은 품질 우열 주장이 아니다.

`minImprovement`와 `maxRegression`은 **해당 지표 단위의 절대값**이다. 반복 측정의 원자료와 중앙값을 함께 보존한다. 통계적 유의성·환경 잡음 제거를 자동 보장하지 않으므로 실제 지연시간/처리량을 사용할 때 반복 수와 허용폭을 사전에 정해야 한다.

## Pi 세션에서의 사용

메인 세션의 흐름은 **구체화 → 설정 작성 → 합의 확인 → 분리 실행 → 결과 검증**이다. 엔진은 구현·검증·비교만 맡고, 의도 파악과 명세는 메인이 사용자와 함께 한다.

1. **구체화(읽기 전용).** 프로젝트 지침, 현재 동작, 주변 코드, 소유자·호출자, 이전 결정을 먼저 조사해 사용자 판단이 필요 없는 질문은 증거로 답한다. 남은 결정은 가장 근본적인 것부터 **한 번에 하나씩** 사용자와 해결한다: 원하는 사용자 가시 동작, 진실의 원천, 책임 소유자, 허용되는 실패·생략·대체, 제외 범위. 묶음 질문·가정 질문은 하지 않고, 실제 트레이드오프가 있을 때만 선택지를 준다.
2. **설정 작성.** 열린 결정이 없을 때 설정 JSON(의도·제약·필수 요구·상세·검사·목표·후보·평가자)을 쓴다. 구현 방법은 후보 모델에게 맡기고 명세에 지시하지 않는다.
3. **합의 확인.** `bias_workflow` 도구(`action: run`) 또는 `/bias-workflow run <config.json>`이 합의문을 보여 준다. 합의문에는 제약·필수 요구·상세의 **본문 전체**와 검사·목표·예산·검증·역할이 있고, 사용자의 확인이 곧 명세 승인이다. 도구에는 `--yes`가 없고 UI 없이는 합의문만 반환하므로 모델이 이 단계를 건너뛸 수 없다.
4. **분리 실행과 검증.** 엔진은 별도 프로세스로 돌고 완료 시 `summary.json`이 세션에 전달된다. 메인은 `mainToVerify`의 항목을 직접 확인한 뒤 보고한다. 원본에는 아무것도 적용되지 않는다.

## Pi 확장

`extensions/index.ts`가 `pi.extensions`로 선언되어 있고 전역 패키지로 등록되어 있다. 역할 둘: (1) compaction을 "다음 작업의 브리프"로 대체(`src/context/`, 절대 예산 기본 48K—compaction 직후 기준점(접두부+브리프+Pi가 남긴 최근 메시지; 첫 응답의 제공자 실측 프롬프트 크기에서 사용자 메시지 추정치를 뺀 값) 대비 **증가분**에 적용. 고정 접두부는 세지 않고 추정도 안 함; compaction 직후 크기도 추정하지 않고 첫 실측 전까지는 어떤 판단에도 쓰지 않음. 모델 전환·재시작 때는 그때까지의 증가분을 이월해 새 기준점을 재측정. 이월 메시지 크기는 Pi 설정 `compaction.keepRecentTokens`를 따름(이 패키지 설정 아님). 이월 여부는 트리거별 `keepRecent`로 정함: 기본 런 완료 트리거는 이월 없음(브리프만, Pi가 남기려던 메시지는 브리프 입력에 포함), 예산 트리거는 Pi 자름점 유지. Pi는 마지막 compaction 이후 내용이 `keepRecentTokens` 안에 들어가면 compaction을 거부("session too small")하므로 런 완료 트리거는 그 아래에서는 요청하지 않음. 모델별 덮어쓰기, 워크플로 완료 시 최우선 트리거; 실패하면 Pi 기본 요약), (2) 사용자는 `/bias-workflow run <config.json> [--output <dir>] [--yes]`, 모델은 `bias_workflow` 도구(`action: run|validate|status`)로 합의 요약을 사용자에게 보여 확인받은 후 엔진을 분리 실행하고 완료 시 `summary.json`을 세션에 전달(도구에는 `--yes`가 없고 UI 없이는 합의 텍스트만 반환하므로 모델이 합의를 건너뛸 수 없다). 메인은 대화에서 설정 JSON을 쓰고 도구를 부른다. 설정은 `<project>/.pi/bias-workflow.json` → `~/.pi/agent/bias-workflow.json`의 `context` 키(`budgetTokens`, `briefMaxTokens`, `minNewTokensBetweenCompactions`, `candidateMaxTokens`, `triggers{workflowRunCompleted,budget}`, `keepRecent{workflowRunCompleted,budget}`, `briefModel`, `modelOverrides{"provider/id":{budgetTokens,...}}`). 켜고 끄는 스위치는 패키지 등록 여부 하나다. 단독 확인은 별도 세션에서 `pi -e bias-workflow/extensions/index.ts`. 측정 근거는 `../v2/experiments/context-brief/results.md`.

## 증거와 메인 컨텍스트

```text
run/
  run.json                   실행 설정 digest, 검사 pin, 예산
  config.json                실행 당시 설정 사본
  inputs/                    pin된 설정·검사 코드·fixture 원본
  specs/                     버전·부모 digest가 있는 명세
  origin/                    최초 기준선 사본
  round-N/                   후보·봉인 사본·통합본·라운드 결과
  evaluations/eNNNN/         익명화된 평가 사본, 검사 원자료, 판정, verification.json(전사 재생·hygiene), replay-workspace/
  jobs/NNNN/                 요청·stdout/stderr·프로세스·응답·종료 상태
  accepted-N/                채택된 사본
  adoption-N.json            명세/코드/평가의 연결
  events.jsonl               순서 번호가 있는 fsync 이벤트 장부
  result.json                상세 결과·실패·미확인·측정
  summary.json               최대 16 KiB의 전달 요약
```

`summary.json`의 `mainToVerify`는 선택된 결과에 대해 평가자가 확정하지 못한 요구(unknown), `certain`이 아닌 관측(`file:line`과 severity), 검증 층 경고를 모은 목록이다. 메인 세션은 이 목록을 직접 실행·확인한다(하네스는 필터일 뿐 최종 판단을 대신하지 않는다). 검증 층 설정은 `verification` 키(프로토콜 문서 3a).

메인 세션에는 우선 `summary.json`만 전달하고 필요한 근거만 추가 조회한다. 요약에서 잘린 내용은 개수와 `truncated` 표시를 남긴다. **요약 크기 제한이 실제 모델 컨텍스트 절감 효과를 입증하지는 않는다.** 메인 컨텍스트 토큰은 미측정(null)으로 남긴다.

Pi 사용량은 `message_end`의 공급자 보고 값이며 compaction·다른 세션의 비용을 포함하지 않는다. 일반 드라이버 사용량이 없으면 0이 아니라 null이다. 시간/출력/라운드 한도는 있지만 **전체 비용·토큰의 실시간 hard cap은 없다.**

## 안전 경계와 현재 범위

- 작업 사본과 프로세스 분리는 **보안 샌드박스가 아니다**. 드라이버·검사·후보 코드가 같은 OS 계정 권한으로 실행된다. 비신뢰 코드에는 컨테이너/VM 등 별도 실행 경계가 필요하다.
- 기본 읽기 도구만 주는 것과 OS 파일 접근을 강제하는 것은 다르다. 평가 사본의 전후 digest 검사로 변경을 탐지하지만 모든 악의적 부작용을 막지는 않는다.
- 링크/junction, `.git`, `.pi`, `.agents`, `.claude`, `AGENTS.md`/`AGENTS.override.md`/`CLAUDE.md`, `.env*`, 일부 자격 증명 파일, `node_modules`는 사본에 허용하지 않는다. 후보가 만든 제어 파일이 평가자의 시스템 지시로 자동 로드되는 것을 피하기 위해서다. 필요한 프로젝트 규칙은 운영자가 core 제약에 옮겨야 한다. 이것이 모든 비밀 파일을 탐지한다는 뜻은 아니다. 허용 목록을 검토해야 한다.
- 최초 버전은 측정 가능한 기준선·명시적 소스 목록·준비된 외부 검사 환경을 필요로 한다. 빈 프로젝트에서의 초기 명세/코드 생성은 아직 제공하지 않는다. 의존성 설치·빌드 환경 조성·컨테이너 생성·worktree 관리·재개/자동 복구는 제공하지 않는다. 검사/빌드는 입력 사본을 변경하지 말고 출력은 `{artifacts}` 등 별도 위치에 둬야 한다.
- 상세 요구는 독립 평가 대상에 추가된다. 새 검사 명령·성능 정책·권한을 자동 생성하여 실행하지 않는다. 필요하면 운영자가 설정을 수정해 새 run을 시작한다.
- 명세 진화의 의미적 적합성은 모델/드라이버 검토이며 형식 검증만으로 참을 증명하지 않는다.
- 누적 퇴행 비교의 최초 기준선은 **같은 run의 origin**이다. 다른 run까지 이어지는 계보·재개는 아직 없다.
- 실패 시 시작된 형제 작업을 회수한 뒤 차단 상태와 증거를 남긴다. 이전 채택 기록은 보존하지만 실패한 run 전체를 성공으로 보고하지 않는다.
- 사용자의 원본 적용, Git 작업, 실제 모델 실행은 이번 구현의 로컬 테스트에서 수행하지 않았다.

더 자세한 계약: [설계](docs/design.md) · [드라이버 프로토콜](docs/protocol.md)
