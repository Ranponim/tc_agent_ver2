---------------------

실제로 구현한다면 저는 OMP를 수정하지 않고 Dashboard를 OMP의 런타임을 관찰하는 계층(Observability Layer) 으로 설계합니다.



핵심은 OMP는 Agent Runtime, Dashboard는 Runtime Inspector 역할을 하는 것입니다.





---



전체 구조



User

│

▼

Open WebUI

│

▼

OMP Runtime

│

┌──────────────┼──────────────┐

│ │ │

Agent Skill Tool/MCP

│ │ │

└──────────────┼──────────────┘

│

Event Dispatcher

│

┌─────────────┴─────────────┐

│ │

Dashboard API Event Storage

│ │

▼ ▼

React Dashboard Mongo/Postgres



Dashboard는 절대로 Agent를 직접 실행하지 않습니다.



Agent는 Event만 발행합니다.





---



Runtime Event 모델



OMP 내부에는 거의 모든 동작이 있습니다.



예를 들면



Agent Start



↓



Planner



↓



Skill



↓



Tool



↓



Artifact



↓



Memory



↓



Finish



Dashboard 입장에서는 이것들을 모두 Event로 보면 됩니다.



예를 들어



{

"runId":"123",

"type":"agent.started",

"agent":"Planner"

}



{

"runId":"123",

"type":"skill.started",

"skill":"SearchSkill"

}



{

"runId":"123",

"type":"tool.started",

"tool":"postgres"

}



{

"runId":"123",

"type":"tool.finished"

}



{

"runId":"123",

"type":"artifact.created"

}



{

"runId":"123",

"type":"agent.finished"

}



Dashboard는 Event만 받아서 그립니다.





---



Dashboard 화면



저라면 좌측을 Runtime Tree로 만듭니다.



Run



▶ Planner



▶ Search Skill



✓ postgres



✓ vector search



▶ Analysis Skill



✓ python



✓ statistics



▶ Report Skill



Running



Agent가 하나 실행될 때마다 Tree가 계속 자랍니다.



LangGraph Studio와 비슷하지만 더 Agent 중심입니다.





---



오른쪽 Detail



Tree를 클릭하면



Agent



Planner



------------



State



Running



------------



Prompt



...



------------



Input



...



------------



Output



...



------------



Duration



2.3 sec



------------



Children



SearchSkill



AnalysisSkill





---



Tool Detail



Tool를 클릭하면



postgres.query()



Arguments



SELECT ...



Result



250 rows



Latency



58 ms





---



Skill Detail



Skill은 Tool 여러 개를 묶습니다.



Search Skill



Tool1



✓



Tool2



✓



Tool3



Running





---



Agent Timeline



상단에는



10:01:15 Planner



10:01:18 Search



10:01:21 PostgreSQL



10:01:22 MCP



10:01:25 Analysis



10:01:29 Report



실시간으로 추가됩니다.





---



Human In The Loop



여기가 가장 중요합니다.



Agent가



Need Approval



을 발생시키면



Dashboard에는



🟡 Waiting Approval



카드가 생성됩니다.



누르면



Prompt



-----------



Tool



-----------



Arguments



-----------



Reason



-----------



그리고



Approve



Reject



Modify



Take Control



네 개 버튼이 있습니다.





---



Modify



이 기능이 매우 강력합니다.



예를 들어



Agent가



SELECT *



하려고 하면



사람이



SELECT peg,value,time



로 수정합니다.



Dashboard가



resume(runId)



modifiedArguments



를 Runtime에 전달합니다.



Agent는 수정된 Tool Input으로 계속 진행합니다.



Agent는 수정되었는지조차 몰라도 됩니다.





---



Take Control



이건 Copilot처럼 동작합니다.



Agent를 잠시 멈추고



Chat



모드가 됩니다.



사람이



아니 이 KPI 말고



DL MCS를 먼저 분석해



라고 입력합니다.



Dashboard는



agent.override()



를 Runtime으로 보냅니다.



Planner가 새 계획을 생성합니다.





---



Dashboard API



저라면 최소한 이것만 만듭니다.



GET /runs



실행중 목록



GET /runs/{id}



상세



GET /runs/{id}/events



실시간 Event



POST /runs/{id}/approve



승인



POST /runs/{id}/reject



거절



POST /runs/{id}/resume



재시작



POST /runs/{id}/override



사람 개입



POST /runs/{id}/cancel



취소





---



OMP와 가장 잘 맞는 구조



OMP는 agent://, skill://, artifact://, memory:// 같은 리소스를 중심으로 설계되어 있으므로, Dashboard는 이 리소스들의 현재 상태를 시각화하는 역할에 집중하는 것이 좋습니다.



예를 들면



Run



├── agent://planner

│

├── skill://analysis

│

├── artifact://report.md

│

├── memory://working

│

└── tool://postgres



각 노드를 클릭하면 해당 리소스의 현재 상태와 메타데이터를 표시합니다.





---



제가 실제로 구현한다면 추가하는 기능



OMP의 기본 구조만으로도 동작하지만, 운영 환경이라면 다음 네 가지를 추가합니다.



1. 실시간 Event Stream: WebSocket 또는 SSE로 모든 Agent/Skill/Tool 상태를 스트리밍.





2. Execution Graph: Tree가 아니라 DAG 형태로 Agent 간 호출 관계를 시각화.





3. Checkpoint & Resume: 특정 시점에서 실행을 멈추고 다시 이어가기.





4. Human Gate: requiresApproval=true인 Tool이나 Skill은 Dashboard에서 승인될 때까지 대기.







이렇게 하면 Dashboard는 단순한 로그 화면이 아니라 OMP Runtime을 실시간으로 관제하고 필요 시 사람이 개입해 흐름을 수정·재개할 수 있는 운영 콘솔이 됩니다.