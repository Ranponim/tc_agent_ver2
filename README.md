# Agent + Skill Console

Agent + Skill Console은 OMP, pi 같은 에이전트 런타임과 그 런타임이 실행하는
스킬·도구를 한 화면에서 관찰하고 제어하기 위한 범용 대시보드입니다. 특정 TC
파이프라인이나 특정 벤더의 화면이 아니라, 런타임별 프로토콜을 공통 run/event/
artifact/control 계약으로 정규화하는 로컬 통합 골격입니다.

대시보드는 다음 정보를 시간순으로 보여 줍니다.

- 단조 증가하는 sequence를 가진 ordered event와 실행 그래프
- chain-of-thought를 노출하지 않는 reasoning-redacted 요약
- 도구 호출, 결과, 생성 파일과 구조화된 artifact
- 최종 답변, 종료 상태, 경고와 복구 상태
- 승인·거절·수정, steering/take-control, 취소를 포함한 human-in-the-loop 제어

## 빠른 시작

필요한 패키지를 설치합니다.

```powershell
npm ci
```

터미널 두 개에서 API와 Dashboard를 실행합니다.

```powershell
npm run dev:api
```

```powershell
npm run dev:dashboard
```

API 기본 주소는 `http://127.0.0.1:3001`입니다. Dashboard 개발 서버의 실제
주소는 Vite가 터미널에 출력하며, 개발 프록시는 `/runs`, `/artifacts`,
`/runtime`, `/health` 요청을 API의 `127.0.0.1:3001`로 전달합니다.

외부 런타임이 없어도 `test` 모드는 항상 사용할 수 있습니다. 입력 파일은
기본적으로 `fixtures/` 아래에서만 선택할 수 있습니다.

```powershell
Invoke-RestMethod `
  -Method Post `
  -Uri http://127.0.0.1:3001/runs `
  -ContentType application/json `
  -Body '{"mode":"test","inputPath":"sample-design.md"}'
```

## 지원 모드

| 모드 | 구현 | 현재 관찰 범위 |
|---|---|---|
| `test` | `TestPipelineRuntime` | 외부 프로세스 없이 run, 승인, artifact, 종료 흐름을 재현하는 결정적 기본 모드 |
| `omp-rpc` | `OmpRpcAdapter` | OMP의 JSONL RPC lifecycle, 구조화된 extension/skill·tool 이벤트, dialog와 제어 |
| `pi-rpc` | `PiRpcAdapter` | 현재 관찰되는 pi RPC lifecycle, tool 실행, tool result, file write, dialog와 제어 |

OMP 통합은 런타임/extension이 제공하는 구조화된 이벤트를 adapter에서 공통
envelope로 옮기는 방식입니다. pi의 현재 관찰 프로토콜에는 스킬의
started/finished 같은 native lifecycle metadata가 없으므로, Dashboard는 실제
tool call/result, 읽거나 쓴 파일, 승격된 artifact 같은 관찰 가능한 근거만
표시합니다. `/skill:` 같은 프롬프트 문자열을 파싱해 스킬 실행을 추정하지
않으며, 그런 heuristic event를 만들어 내서도 안 됩니다.

OMP를 활성화하려면:

```powershell
$env:OMP_RPC_ENABLED = "1"
npm run dev:api
```

pi를 활성화하려면:

```powershell
$env:PI_RPC_ENABLED = "1"
npm run dev:api
```

사용 가능한 정확한 환경변수는 다음과 같습니다.

| 환경변수 | 기본값/효과 |
|---|---|
| `OMP_RPC_ENABLED` | `1`, `true`, `yes`면 `omp-rpc` 등록 |
| `OMP_RPC_COMMAND` | 기본 `omp`; 값이 있으면 명시적 enable 없이도 등록 |
| `OMP_RPC_ARGS` | 기본 `--mode rpc --no-session`; 공백으로 분리 |
| `PI_RPC_ENABLED` | `1`, `true`, `yes`면 `pi-rpc` 등록 |
| `PI_RPC_COMMAND` | 기본 `pi`; 값이 있으면 명시적 enable 없이도 등록 |
| `PI_RPC_ARGS` | 기본 `--mode rpc --no-session`; 공백으로 분리 |
| `PI_RPC_PROVIDER` | pi 실행 시 `--provider` 값 |
| `PI_RPC_MODEL` | pi 실행 시 `--model` 값 |
| `TC_DATA_DIR` | 기본 `<repo>/data`; event/artifact 저장 루트 |
| `TC_INPUT_ROOT` | 기본 `<repo>/fixtures`; 허용되는 입력 파일 루트 |
| `HOST` / `PORT` | API bind 주소, 기본 `127.0.0.1:3001` |
| `LLM_PROVIDER` | Oracle provider: `mock` 또는 `minimax`; 기본 `mock` |
| `MINIMAX_API_KEY` | `minimax` 사용 키. 없으면 mock provider로 fallback |
| `MINIMAX_MODEL` | 기본 `MiniMax-M3` |
| `MINIMAX_BASE_URL` | 기본 `https://api.MiniMax.chat/v1` |

`OMP_RPC_ENABLED=0` 또는 `PI_RPC_ENABLED=0`은 대응 모드를 명시적으로 끕니다.
API가 실제로 등록한 모드와 Oracle provider는 `GET /runtime/info`와 API 시작
로그에서 확인할 수 있습니다.

## 구조와 데이터 흐름

```text
React Dashboard
  │ REST / SSE / control command
  ▼
Fastify API ── RuntimeManager ── generic PipelineRuntime/RuntimeControl
                                  │
                                  ├─ TestPipelineRuntime
                                  ├─ OmpRpcAdapter
                                  └─ PiRpcAdapter
                                        │ JSONL stdin/stdout
                                        ▼
                                  upstream RPC process

upstream event
  → adapter mapping
  → summary + reasoning redaction
  → OrderedUpstreamEvents
  → JsonlEventStore + LocalArtifactStore
  → SSE/REST
  → Dashboard
```

Dashboard는 REST로 run과 artifact를 읽고 SSE로 sequence 이후의 이벤트를
재생합니다. Fastify API는 입력을 검증하고 `RuntimeManager`에 위임합니다.
`RuntimeManager`는 공통 `PipelineRuntime`, `RuntimeContext`,
`RuntimeControl` 계약으로 실행과 제어를 관리합니다.

OMP/pi adapter는 자식 프로세스와 newline-delimited JSON을 주고받습니다. 원시
payload는 adapter 경계에서 해석하고, Dashboard에는 안정적인
`schemaVersion`, `runId`, `sequence`, `nodeId`, `type`, `source`,
`visibility`, `payload` envelope만 보냅니다. 벤더별 raw payload는 adapter
밖으로 새지 않아야 하며, 공통 Dashboard 계약에 에이전트마다 조건 분기를
하나씩 추가하는 방식으로 확장하지 않습니다.

`OrderedUpstreamEvents`는 정규화, artifact 승격, `artifact.created` 기록을
직렬화합니다. adapter는 terminal event를 받은 뒤 이 queue를 `drain()`하고
나서만 실행을 끝냅니다. 따라서 마지막 upstream 근거와 artifact가
`run.finished`보다 먼저 저장됩니다.

Dialog는 공통 승인 요청으로 바뀌고, Dashboard의 approve/reject/modify 응답은
adapter가 다시 native `extension_ui_response`로 번역합니다. take-control은
native `steer`, cancel은 native `abort`로 전달됩니다.

## 이벤트, 요약, artifact

이벤트 envelope와 control/artifact 인터페이스의 기준은
`src/contracts.ts`입니다.

- `sequence`는 run 안에서 단조 증가하며 SSE replay 기준입니다.
- `eventId`는 저장된 이벤트의 식별자이고, control의 `commandId`는 재시도
  idempotency에 사용합니다.
- raw thinking/reasoning과 `<think>...</think>` 내용은 `[redacted]` 또는
  operator-safe summary로 바꿉니다.
- 성공한 structured deliverable의 `matrix`, `markdown`, `report`, `output`,
  `document`와 충분히 긴 plain Markdown `content`는 Markdown artifact로
  승격됩니다.
- structured tool result replay는 run ID, tool call ID, deliverable field에서
  만든 결정적 identity로 기존 persisted artifact를 재사용합니다.
- 성공한 `write`/`write_file` call이 만든 파일은 원본을 이동하거나 삭제하지
  않고 byte 그대로 artifact store에 복사합니다.
- 파일 읽기 실패는 `artifact.promotion_failed` 경고로 남기며, 성공 artifact가
  있는 후속 upstream 오류는 `completed_with_warnings`가 될 수 있습니다.

기본 저장 위치는 다음과 같습니다.

```text
data/
├─ events/
│  └─ <runId>.jsonl
└─ artifacts/
   ├─ <artifactId>-<safe-name>
   └─ <artifactId>.metadata.json
```

`TC_DATA_DIR`을 지정하면 `events/`와 `artifacts/`가 그 아래에 생깁니다.
artifact metadata에는 `size`, `sha256`, `contentType`, `kind`가 저장되고,
`GET /artifacts/:artifactId`는 text 변환 없이 원래 byte를 내려줍니다.

## 주요 API

| Method | Path | 용도 |
|---|---|---|
| `GET` | `/health` | API health |
| `GET` | `/runtime/info` | 등록된 runtime mode와 Oracle provider |
| `POST` | `/runs` | run 생성 |
| `GET` | `/runs`, `/runs/:runId` | run 목록/상세 |
| `GET` | `/runs/:runId/events?after=<sequence>` | ordered event replay |
| `GET` | `/runs/:runId/stream?after=<sequence>` | SSE live stream |
| `GET` | `/runs/:runId/artifacts` | run artifact 목록 |
| `GET` | `/artifacts/:artifactId` | artifact byte 다운로드 |
| `POST` | `/runs/:runId/commands/:command` | `approve`, `reject`, `modify`, `resume`, `cancel`, `take-control` |
| `POST` | `/runs/:runId/oracle/advise` | `approve`, `reject`, `modify`, `review` 조언 |

Control command에는 최신 sequence를 기준으로 한 `expectedSequence`가 필요합니다.
오래된 브라우저가 새로운 gate를 승인하지 못하게 하는 optimistic concurrency
검사입니다.

## 다음 adapter 예시: `cline_cli`

`cline_cli`는 **아직 구현되어 있지 않습니다**. 아래 목록은 다음 adapter를
추가할 때 사용할 구체적인 구현 체크리스트입니다.

1. **RPC/stream transport**
   - `cline_cli`가 실제로 제공하는 stdio, socket, HTTP/SSE 중 하나의 공식
     transport를 확인합니다.
   - JSONL stdio라면 `src/upstream/transport.ts`의 `UpstreamTransport`를
     재사용하고, 다른 transport라면 같은 `onEvent`, `onExit`,
     `onParseError`, `send`, `close` 의미를 구현합니다.
   - partial line, malformed frame, stderr, process exit, close race를 fixture로
     검증합니다.

2. **Adapter와 event mapping**
   - `src/upstream/cline.ts`에 `PipelineRuntime.execute(RuntimeContext)`와 필요한
     `RuntimeControl`을 구현합니다.
   - 모든 이벤트를 stable `nodeId`, `source`, `type`을 가진 공통 envelope로
     매핑하고 sequence 할당은 `EventStore`에 맡깁니다.
   - vendor raw payload는 이 파일 안에서 요약하고 공통 contract에
     `cline_cli` 전용 raw branch를 추가하지 않습니다.

3. **Terminal semantics**
   - 어떤 native frame이 정상 완료, 경고 포함 완료, 실패, 거절, 취소인지
     명시합니다.
   - terminal 신호를 받기 전의 모든 event/artifact 작업을 ordered queue에
     넣고, `drain()` 완료 전에는 adapter의 `execute()`를 resolve하지 않습니다.
   - process exit와 protocol terminal frame이 경합해도 run terminal event가
     한 번만 생성되게 합니다.

4. **Tool identity와 redaction**
   - start/update/end 전체에서 안정적인 tool call ID를 보존합니다.
   - native ID가 없다면 adapter 경계에서 재생 가능한 결정적 ID 정책을 먼저
     정의합니다.
   - chain-of-thought, hidden prompt, token, credential, 개인 정보는 event
     payload에 넣지 않고 operator-safe summary/evidence reference만 남깁니다.

5. **Dialog, 승인, 제어**
   - native dialog/approval을 `RuntimeContext.requestApproval()`로 변환합니다.
   - approve/reject/modify를 원래 dialog ID와 editable field에 맞게 native
     응답으로 되돌립니다.
   - steering, cancel, take-control을 `RuntimeControl`에 연결하고 upstream ACK
     이후에만 성공 control event를 기록합니다.

6. **Artifact와 file-write promotion**
   - structured result와 긴 Markdown을 `summarizeAndPromote()` 규칙으로
     승격합니다.
   - native file-write event가 있다면 call ID와 허용된 path를 start/end에
     연관시키고 byte 그대로 복사합니다.
   - run ID + tool call ID + deliverable field identity로 replay가 persisted
     artifact를 중복 생성하지 않게 합니다.

7. **등록과 capability**
   - `src/contracts.ts`의 `runModeSchema`에 새 mode를 추가합니다.
   - `src/upstream/index.ts`의 adapter ID, factory, 목록 export를 갱신합니다.
   - `src/server.ts`에 `CLINE_CLI_ENABLED`, `CLINE_CLI_COMMAND`,
     `CLINE_CLI_ARGS` 같은 **새 환경변수를 실제 구현과 함께** 추가합니다.
     현재 저장소에는 이 변수들이 존재하지 않습니다.
   - `/runtime/info`의 capability/등록 상태와 Dashboard의 generic status,
     terminal, warning 렌더링이 기존 mode와 호환되는지 확인합니다.

8. **검증**
   - 실제 transcript를 닮은 fixture와 adapter unit test를
     `tests/upstream-cline.test.ts`에 추가합니다.
   - factory/registration, dialog round trip, steering/cancel, redaction,
     ordering, replay/idempotency, binary artifact를 각각 검증합니다.
   - fake transport E2E를 먼저 만들고, 실제 `cline_cli` binary가 설치된
     환경에서만 실행되는 별도 real E2E로 최종 계약을 확인합니다.

## 유지보수 원칙

### Schema와 상태

- `schemaVersion: 1` envelope와 기존 status 의미를 깨는 변경은 migration과
  replay fixture 없이 배포하지 않습니다.
- terminal status는 `completed`, `completed_with_warnings`, `failed`,
  `rejected`, `cancelled` 중 하나이며 terminal run에 control을 다시 적용하지
  않습니다.
- 서버 재시작 시 terminal history는 읽기 전용으로 복구합니다. terminal
  event가 없는 history는 upstream을 몰래 재실행하지 않고
  `reason=server_restart`인 `run.failed`로 마감합니다.
- 마지막 근거와 artifact를 저장한 뒤 terminal event를 써야 합니다.

### 보안과 데이터 무결성

- 입력 path는 `TC_INPUT_ROOT` 아래로 resolve하며 traversal이나 임의 절대경로를
  허용하지 않습니다.
- raw reasoning, secret, credential, 내부 host, 개인정보를 event/log/error에
  남기지 않습니다.
- artifact는 string으로 재인코딩하지 말고 byte 단위로 저장·다운로드하며
  `size`와 `sha256`을 보존합니다.
- event 열람 권한과 artifact 다운로드 권한은 실제 운영 환경에서 별도로
  설계해야 합니다.

### 테스트 전략

production behavior 변경은 RED를 먼저 확인한 뒤 최소 구현으로 GREEN을 만들고,
다음 전체 검증을 실행합니다.

```powershell
npm test
npm run typecheck
npm run build:dashboard
```

Adapter에는 mapper unit test, fake transport protocol round trip, RuntimeManager
integration, recovery/replay, Dashboard 상태 렌더링 테스트가 필요합니다. 실제
외부 binary/extension 계약 테스트는 prerequisite가 없을 때만 명시적으로
skip하고, 설치된 환경에서는 fake로 대체하지 않고 실제 코드를 실행합니다.

## 문제 해결

1. `GET /health`로 API 생존 여부를 확인합니다.
2. `GET /runtime/info`와 API 시작 로그의 `Available runtime modes`로 adapter
   등록 여부를 확인합니다.
3. `<TC_DATA_DIR>/events/<runId>.jsonl`과
   `GET /runs/:runId/events`에서 마지막 sequence, terminal event,
   `artifact.promotion_failed`를 확인합니다.
4. upstream JSON parse/process 오류는 API 프로세스의 stdout/stderr와 run의
   redacted failure event를 함께 확인합니다.
5. artifact는 metadata의 `size`/`sha256`과 다운로드 응답의
   `Content-Length`/`X-Content-SHA256`을 비교합니다.
6. Dashboard가 갱신되지 않으면 SSE의 `after` sequence와 브라우저 네트워크
   탭을 확인합니다.

## 현재 제한 사항

- 현재 관찰되는 pi 프로토콜에는 native skill lifecycle metadata가 없습니다.
  pi의 스킬 사용 여부는 tool/file evidence 이상으로 추정하지 않습니다.
- `tests/fixtures/pict-extension-contract.test.ts`의 실제 pict extension 계약
  테스트는 `~/.pi/agent/extensions/pict-test-designer.ts`가 설치된 경우에만
  3개 실제 동작 테스트를 실행합니다.
- 인증과 upstream 자격 증명은 OMP/pi 등 각 런타임이 소유합니다. 이 저장소가
  upstream 로그인을 대체하지 않습니다.
- 로컬 JSONL event store와 filesystem artifact store는 개발·통합용입니다.
  다중 사용자 운영 환경의 인증, 권한, 감사, locking을 제공하는 production
  시스템이 아닙니다.

## 디렉터리 안내와 확장 지점

| 경로 | 역할 |
|---|---|
| `src/contracts.ts` | run/event/artifact/control 공통 schema와 interface |
| `src/runtime.ts` | 실행 상태, 승인 gate, control, terminal summary, recovery |
| `src/api.ts` | Fastify REST/SSE API |
| `src/server.ts` | 저장소와 runtime 구성, 환경변수, API 시작 |
| `src/event-store.ts` | run별 append-only JSONL event store |
| `src/artifact-store.ts` | byte + metadata 기반 local artifact store |
| `src/upstream/transport.ts` | 공통 JSONL stdio transport |
| `src/upstream/omp.ts` | OMP RPC adapter와 event/control mapping |
| `src/upstream/pi.ts` | pi RPC adapter와 event/control mapping |
| `src/upstream/ordered-events.ts` | event/artifact 직렬 처리와 drain ordering |
| `src/upstream/summarize.ts` | 요약, reasoning redaction, structured result 승격 |
| `src/upstream/file-artifacts.ts` | 성공한 file-write 관찰과 byte 승격 |
| `src/upstream/dialog.ts` | native dialog와 공통 approval 변환 |
| `src/upstream/index.ts` | adapter export/factory 확장 지점 |
| `dashboard/src/App.tsx` | generic run graph, timeline, terminal, approval UI |
| `dashboard/src/api.ts` | Dashboard REST/SSE client |
| `tests/fixtures/fake-upstream.ts` | upstream protocol fixture |
| `docs/skill-integration.md` | 상세 event/artifact/HITL 통합 계약 |
