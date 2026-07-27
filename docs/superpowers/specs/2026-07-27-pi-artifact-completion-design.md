# pi 산출물 완료 처리 설계

## 목표

pi 스킬이 파일이나 구조화된 도구 결과를 성공적으로 생성한 뒤 후속 응답에서
오류가 발생하더라도, 대시보드가 성공한 산출물을 잃지 않고 실행 상태와 경고를
정확하게 표시한다.

검증 기준은 실제 실행 `run_3be43864-e8f`이다.

- `pict-test-designer` 스킬 파일을 읽은 사실이 이벤트에 남는다.
- `design_pairwise_tests`가 만든 28개 케이스와 621개 pair 결과가 artifact로 보인다.
- `write` 도구가 만든 `car_popularity_model.txt`가 해당 run의 artifact로 보인다.
- 정상 수정 후 pi는 최종 설명까지 생성하고 `completed`로 끝난다.
- 산출물 생성 후 별도의 upstream 오류가 발생하는 경우에는
  `completed_with_warnings`로 끝나며 오류 정보가 숨겨지지 않는다.
- 최종 답변에는 `toolUse` 상태의 “생성하겠습니다” 문장이 선택되지 않는다.

## 확인된 근본 원인

pi 확장
`C:\Users\aruca\.pi\agent\extensions\pict-test-designer.ts`의
`execute()`가 다음과 같은 일반 객체를 직접 반환한다.

```ts
return {
  ok: true,
  caseCount: cases.length,
  matrix: renderMatrix(parameters, cases)
};
```

현재 pi RPC 도구 계약은 iterable한 `content`를 포함한 ToolResult를 기대한다.
도구 계산과 이벤트 출력까지는 성공하지만 pi가 다음 모델 메시지를 구성하면서
반환값의 `content`를 순회하여 `content is not iterable`로 종료한다.

별도로 대시보드의 자동 artifact 승격기는 테스트 fixture에서 사용한
`event.toolResult`만 검사한다. 실제 pi 이벤트는 결과를 `event.result`에
전달하므로 matrix를 artifact store로 복사하지 못한다. `write` 도구가 생성한
파일도 파일시스템에는 존재하지만 run artifact로 연결되지 않는다.

## 검토한 접근

### A. 대시보드에서 오류만 무시

기존 `completed` 상태를 유지하고 마지막 성공 이벤트만 보여준다. 변경량은 작지만
pi 확장 오류가 계속 발생하며 실행 이력이 성공으로 위장된다. 채택하지 않는다.

### B. pi 확장 계약만 수정

정상 실행은 복구되지만 다른 스킬이나 후속 응답 오류에서 동일하게 artifact와
상태가 분리된다. 범용 dashboard라는 목표를 만족하지 못한다. 단독으로 채택하지
않는다.

### C. 확장 계약 수정과 범용 대시보드 복구를 함께 적용

근본 원인을 제거하고 실제 pi 이벤트 구조를 지원한다. 성공한 산출물과 후속 오류를
각각 보존할 수 있다. 이 접근을 채택한다.

## 설계

### 1. pi 확장의 ToolResult 계약

`design_pairwise_tests.execute()`는 성공과 실패 모두 pi의 ToolResult 구조로
반환한다.

```ts
{
  content: [{ type: "text", text: "생성 결과 요약과 matrix" }],
  details: {
    ok: true,
    totalPairs,
    caseCount,
    matrix,
    cases,
    constraints
  }
}
```

오류 결과는 사용자에게 표시할 text와 `details.ok = false`를 포함한다. 대용량
구조 데이터는 `details`에 유지하고 모델에 필요한 요약만 `content`에 둔다.

### 2. 구조화된 결과의 artifact 승격

artifact 승격기는 vendor별 필드 이름을 상위 adapter에 퍼뜨리지 않고 다음 후보를
순서대로 검사한다.

1. `toolResult`
2. `result`
3. 각 결과 객체의 `details`
4. `content`의 JSON 또는 markdown text

`matrix`, `markdown`, `report`, `output`, `document`처럼 기존에 인정한 deliverable
필드는 현재 규칙대로 저장한다. 같은 tool call과 필드에서 중복 artifact가
생성되지 않도록 결정적인 deduplication key를 사용한다.

### 3. `write` 결과의 파일 artifact 연결

`tool_execution_start`에서 `toolCallId`, tool name, 대상 path를 기록하고,
동일 call의 성공 `tool_execution_end`에서 파일을 읽어 artifact store에 복사한다.

- 성공한 `write` 계열 도구만 대상이다.
- 실제 파일이어야 한다.
- run 중 관찰된 명시적 path만 읽는다.
- 파일명과 확장자를 보존한다.
- 텍스트와 binary를 모두 byte 단위로 저장하고 content type을 추론한다.
- 읽기 실패는 run 실패로 바꾸지 않고 `artifact.promotion_failed` 경고 이벤트로
  남긴다.

원본 작업 파일은 이동하거나 삭제하지 않는다.

### 4. 종료 상태 분류

Run 상태에 `completed_with_warnings`를 추가한다.

- upstream이 정상 종료하면 `completed`
- upstream terminal event가 오류이고 성공 artifact가 하나 이상 있으면
  `completed_with_warnings`
- upstream terminal event가 오류이고 성공 artifact가 없으면 `failed`

`completed_with_warnings`는 terminal 상태이며 재시작 복구, SSE 상태 갱신,
run 목록, 상태 chip에서 동일하게 유지된다. `run.finished` payload에는
`status`, `warnings`, `artifactCount`가 포함된다.

### 5. 최종 답변 선택

`stopReason = toolUse`인 assistant 메시지는 최종 답변 후보에서 제외한다.
정상적인 `stop` 메시지를 우선하고, 없으면 잘못된 중간 문장을 선택하지 않는다.

산출물만 성공한 warning run에서는 완성되지 않은 문장을 합성하지 않고
`finalAnswer`를 생략한다. artifact 목록과 warning 정보가 최종 근거가 된다.

### 6. UI

`completed_with_warnings`는 완료와 실패 사이의 주황색 상태로 표시한다.
Terminal 카드에는 다음을 보여준다.

- 생성된 artifact 수
- upstream warning 메시지
- 성공한 산출물은 다운로드 가능하다는 안내

기존 artifact strip과 링크를 그대로 재사용한다.

## 테스트

구현은 TDD 순서로 진행한다.

1. pi 확장의 ToolResult가 iterable `content`와 구조화된 `details`를 반환하는 테스트
2. 실제 pi `result.details.matrix` 이벤트가 markdown artifact로 승격되는 테스트
3. 성공한 `write` start/end 이벤트가 생성 파일을 run artifact로 연결하는 테스트
4. artifact 이후 upstream 오류가 `completed_with_warnings`가 되는 테스트
5. artifact 없는 upstream 오류가 `failed`가 되는 테스트
6. `toolUse` 중간 문장이 `finalAnswer`로 선택되지 않는 테스트
7. 재시작 복구와 dashboard 상태 렌더링 테스트
8. pi RPC E2E에서 오류 없이 최종 응답, matrix artifact, 작성 파일 artifact 확인

## 범위

이번 변경은 pi 도구 결과 계약과 범용 upstream artifact/종료 처리에 한정한다.
스킬 명령 자체를 문자열 휴리스틱으로 감지하거나 별도의 pi 스킬 lifecycle
이벤트를 만들어내지는 않는다.
