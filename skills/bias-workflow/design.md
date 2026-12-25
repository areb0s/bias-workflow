# 설계부터 겨루기

후보들이 구현 대신 설계 스케치를 만들어 겨루고, 하나로 합친 설계로 구현한다. 스케치는 타입, 함수 시그니처, 모듈 구성이고 함수 몸체는 비워 둔다.

## 사실을 먼저 채운다

바꿀 코드가 닿는 시스템이 어떻게 돌아가는지를 사실 파일에 적는다. 파일 이름만 적는 것으로는 부족하다. 소유권이나 계층을 바꾸는 설계면 지금 모양이 된 이유도 찾아 적는다.

## 설계 후보를 돌린다

[parallel.md](parallel.md)대로 기준을 쓰고, 작업 위치를 만들고, 후보와 심판을 돌린다. 메시지만 아래 것을 쓴다.

```
산출물: 이 저장소에서 아래 요청을 구현하기 위한 설계 스케치. 타입, 함수 시그니처, 모듈 구성을 코드로 적고 함수 몸체는 not implemented로 비워 둬.
이 저장소에 대한 사용자 요청:
<요청 원문 그대로>
의도:
<의도 확인에서 사용자가 맞다고 한 한 문장 그대로>
사용자가 고른 내용:
- <사용자가 확인한 줄 그대로>
확인된 사실: <사실 파일 경로>
작업 위치: <이 후보 전용 폴더>
작업 위치에 산출물을 만들고, <작업 위치>/rationale.md에 한 쪽으로 이것을 적어: 문제, 호출하는 쪽의 사용 예, 모양과 그 이유, 받아들인 단점, 고려한 다른 모양과 버린 이유, 열린 질문과 위험, 구현의 첫 단계.
설계 지침:
- Caller's usage first. Write the README-style usage and two or three real call sites before the types, then derive the type sketch from them. The usage is the spec. The two must agree, so reconcile the sketch to the usage, not the reverse.
- Data structures first. Get the core types right and the code becomes obvious. Trace each dominant access pattern through the proposed structure. If the answer is "we'll add a map / index / cache later," the structure is wrong.
- Interface depth. Compare the capability hidden behind the public surface relative to the size of that surface. Prefer a simple interface that pulls complexity into the callee, even when the implementation becomes less simple. Do not put transport or wire types on the public API. Parse into domain types behind the interface.
- Shared state: if two actors might both write, ask "what happens?" If the answer isn't "nothing," default to per-actor state with a merge at the read boundary.
- Make boundaries visible. `not implemented` errors for bodies, `// TODO` pseudocode for tricky logic, doc comments stating intent and invariants. A reader should trace data from input to output by reading types and signatures alone.
- Encode invariants in types: hard-to-misuse types > runtime checks > prose comments.
- Validate at boundaries, trust types inside. Business logic as pure functions. The shell stays thin.
- Single source of truth per invariant. Derive instead of sync.
- Idempotent state transitions where applicable. Ask what happens if the operation runs twice or crashes halfway.
- Short call chains. If tracing the flow needs more than three files, flatten the hierarchy.
You are one of the parallel runners. Produce the best design your model can make. Don't hedge against the others. Differences between candidates are the signal used to pick a base and graft. Converging on a safe-looking middle defeats the exploration.
---
실행 환경:
- 물어볼 사람이 없다. 스스로 정하고 끝까지 설계해.
- 작업 위치 안에서만 써.
- 커밋하지 말고 git add -A로 스테이지만 해.
```

## 하나로 합친다

합치기 전에 구조가 서로 다른 후보가 둘 이상 있어야 한다. 첫 후보로 충분해 보여도 그렇다. 한 모양 안의 작은 차이는 다른 구조로 치지 않는다.

아래에 걸리는 설계는 고치거나 버린다.

- 공개 인터페이스는 큰데 감추는 복잡함이 적다.
- 내부 결정 하나를 여러 모듈이 알아야 한다.
- 지식이 아니라 실행 순서로 모듈을 나눴다.
- 같은 인자를 그대로 넘기기만 하는 메서드가 있다.
- 한 상태를 둘 이상이 쓰거나 따로 복사해 둔다.
- 같은 일을 하는 길이 둘 이상이다.
- 밖에서 모듈의 내부를 가져다 쓸 수 있다.
- 손으로 맞춰야 하는 같은 목록이 여러 곳에 있다.

바탕을 고르고 장점을 옮기는 방법은 parallel.md와 같다. 쓸 만한 후보끼리는 더 작고 단순한 인터페이스 뒤에 더 많은 복잡함을 감추는 쪽을 고른다. 다음에 고칠 사람은 자기가 연 파일만 보고, 가장 가까운 예를 베끼고, 컴파일되는 가장 짧은 길로 가는 에이전트라고 본다. 파일 하나만 보고 맞아 보이는 변경이 저장소 전체에서도 맞는 설계를 고른다.

합친 설계는 프로젝트가 아니라 세션 임시 폴더에 두고, rationale에 바탕과 옮긴 것, 버린 것과 그 이유를 더한다. 사용자가 구현 전에 보여 달라고 했을 때만 멈춰서 보여 주고, 아니면 바로 구현한다.

## 설계대로 구현한다

[SKILL.md](SKILL.md)의 2번으로 돌아가 단일인지 독립 병렬인지 정한다. 어느 쪽이든 사실 파일에 합친 설계의 위치와 "구현은 이 설계를 따른다"를 더해 구현하는 하위 에이전트에게 전한다.

합친 설계는 구현이 지킬 약속이다. 설계와 다르게 해야 하면 조용히 넘기지 말고, 설계가 틀렸는지, 요구를 놓쳤는지, 구현이 지나친지 따져 보고 마무리 답에 밝힌다.

## 설계를 버릴 때

설계가 받아 주지 못하는 문제가 되풀이되면 덧대지 말고 설계를 버린다. 예외 한두 개는 이유가 아니다. 이런 것이 되풀이될 때다.

- 상관없는 코드 여러 곳에 같은 우회가 생긴다.
- 서로 무관한 예외마다 따로 분기가 필요하다.
- 타입을 억지로 풀어야 컴파일된다.
- 공유하지 않는다던 상태에 잠금이 필요해진다.
- 호출하는 쪽이 내부 규칙을 알아야 쓸 수 있다.
- 설계와 어긋나는 같은 모양이 둘 이상 나온다.

지금까지 만든 것을 다시 읽어 사실 파일에 더하고, 새로 안 제약을 처음부터 알았던 것처럼 놓고, 더하기 전에 덜어 낸 뒤 설계 후보를 다시 돌린다.
