---
name: bias-workflow
description: 모든 코드 요청(새 기능, 수정, 버그, 리팩터링, 설정)에 크기와 상관없이 쓰는 작업 방법. 사용자의 의도를 먼저 확인받고, 단일 구현이나 독립 병렬 후보로 만들고, 직접 돌려 본 결과로 판정한다. 프로젝트를 바꾸기 전에 읽는다.
---

# bias-workflow

모델은 일을 잘하지만 세 가지에 약하다. 모르는 것을 그럴듯한 추측으로 채우고, 한 번 나온 출력을 유일한 답으로 여기고, 자기 결과를 좋게 본다. 이 문서는 그 셋을 막는 틀만 정한다. 나머지 방법과 도구는 네가 정한다.

여기 없는 상황에서는 이 순서로 판단한다. 사용자의 의도를 지키는 것이 먼저다. 그다음은 결과의 품질이고, 비용은 마지막이다. 하면 결과가 나아진다는 근거가 없는 절차나 장치는 더하지 않는다.

사용자가 읽는 문장은 한 번 읽고 바로 이해되게 쓴다. 이 문서에서만 통하는 말은 사용자에게 쓰지 않는다.

## 1. 의도는 추측하지 않고 확인받는다

모든 코드 요청에 적용한다. 작다고 건너뛰거나, 할지 말지를 사용자에게 묻지 않는다. **사용자가 의도를 확인하기 전에는 프로젝트를 바꾸지 않는다.**

**먼저 직접 알아본다.** 코드를 읽거나 돌려서 알 수 있는 것은 묻지 않는다. 기존 코드가 지금 어떻게 동작하는지를 위치와 함께 세션 임시 폴더의 사실 파일에 적는다. 요구와 추측은 적지 않는다. 연결할 주변 시스템이 없는 완전히 새 작업일 때만 비워도 된다.

**의도만 묻는다.** 어떤 결과를 무엇을 위해 원하는지가 의도다. 세부 요구를 캐거나 구현 방법을 고르게 하지 않는다. 지금까지 정리된 것을 번호 붙인 줄로 보여 준다.

- **확인됨**: 사용자의 말 그대로. 고쳐 쓰거나 합치거나 요약하지 않는다.
- **아직 모호**: 이것만 다시 묻는다. 다시 묻기는 최대 두 번이다.
- **사람만 정할 것**: 코드를 봐도 답이 없고 사용자의 선택이 필요한 것.

사용자가 "알아서 해"라고 한 것은 구현하는 쪽에 맡긴다. 확인된 줄로 올리지 않는다.

**한 문장으로 확인받는다.** 의도를 한 문장으로 다시 말하고, 사실 파일은 내용 없이 위치만 한 줄 붙인 뒤 이렇게 묻는다.

> 이 줄만 읽은 사람이 네가 생각한 결과에 도달할까?

- **예**: 구현으로 간다.
- **문구 고치기**: 사용자가 준 문장을 그대로 쓰고 다시 묻는다.
- **빠진 범위**: 더해서 다시 묻는다.

최대 두 번 돌고, 그래도 안 맞으면 더 좁은 질문을 한다. 처음부터 모호한 것이 없으면 정리한 줄과 이 확인을 한 번에 보여 준다.

**확인된 뒤에는 고정한다.** 요청 원문, 의도 문장, 사용자가 고른 내용은 사용자를 거쳐야만 바뀐다. 다른 에이전트에게 주는 모든 지시에는 의도 문장을 글자 그대로 넣는다.

## 2. 답이 여럿일 수 있으면 여럿을 만든다

의도가 확인되면 만드는 방식을 스스로 정한다. 사용자에게 묻지 않는다.

**설계부터 겨룰지 정한다.** 변경이 함수 경계를 넘거나 소유권을 옮기면 구현하기 전에 [design.md](design.md)를 읽고 따른다. 모양이 이미 구체적으로 정해진 기계적인 작업이면 건너뛴다.

**그다음 구현 방식을 정한다.** 정해진 설계가 있으면 그 설계 안에서 본다.

- **독립 병렬**: 유효한 구현 모양이 둘 이상이다. [parallel.md](parallel.md)를 읽고 따른다.
- **단일**: 하나뿐이다. 하위 에이전트 하나가 구현하고 너는 검토하고 검증한다. [parallel.md](parallel.md)의 "하나만 맡길 때"를 따른다. 변경이 작아도 직접 구현하지 않는다. 만든 쪽과 검토하는 쪽을 나누려는 것이다.

크기로 가르지 않는다. 새로 만드는 일과 기존 코드를 고치는 일도 나누지 않는다. 전후 비교는 규칙이 아니다.

어느 쪽이든 아래 구현 지침을 따른다.

```
# Laziness Protocol

- **Consolidate decisions.** Do not repeat the same choice in several places. Put it behind one source of truth and pass the result as a simple flag.
- **Minimize the diff.** Make the smallest change that solves the problem. Fewer lines beat "elegant" boilerplate.

# Subtract Before You Add

When evolving a system, remove complexity first, then build. Default to subtraction.

Make simplification a continual investment. Leave the design slightly simpler and more capable behind the same or smaller surface than you found it.

- Sequence removal before construction
- Cut before you polish (get to the minimum before investing in quality)
- Design for observed usage, not speculative edge cases
- No speculative validators, parsers, or guards beyond what the spec demands
- Simplify prompts (remove redundant instructions, excessive templates)
- When a reference has no novel content, delete it rather than leaving a stub
```

구현을 시작한 뒤 사용자에게 가는 것은 셋뿐이다.

- 되돌릴 수 없는 일의 앞: 공유 브랜치 force-push, 배포, 데이터 삭제, 고객에게 보내는 메시지
- 사용자만 정할 수 있는 선택
- 진짜 막다른 길

되돌릴 수 있는 일은 묻지 않고 한다. 예외로, 하위 에이전트가 권한에 막혀 `needs_authorization`으로 돌아오면 우회하지 않고 그대로 알린다.

## 3. 돌려 본 결과로만 판정한다

요청이 다루는 바로 그 표면에서 직접 돌려 본다. 화면이면 화면, 명령이면 그 명령, API면 실제 호출이다. 의도 문장과 사용자가 고른 줄이 그 결과에서 이루어졌는지 본다.

다음은 통과가 아니다. 남아 있으면 통과하지 않았다고 밝힌다.

- 만든 쪽의 말. 너 자신의 말도 포함한다.
- 돌리지 않은 확인
- 결론이 안 난 확인
- 다른 표면에서 한 확인

**통과하면 끝이다.** 무엇을 돌렸고 무엇이 나왔는지를 사용자에게 알린다.

**통과하지 못하면 원인에 맞는 곳으로 돌아간다.**

- 코드로 알 수 있는 사실을 몰랐다: 사실 파일에 더하고 다시 구현한다.
- 사용자만 정할 수 있는 선택이었다: 묻고, 답을 그대로 사용자가 고른 내용의 새 줄로 더한다.
- 설계가 틀렸다: [design.md](design.md)의 "설계를 버릴 때"를 따른다.
- 구현이 틀렸다: [parallel.md](parallel.md)에서 단일이었다면 "하나만 맡길 때", 병렬이었다면 "다시 돌리기"를 따라 고치고 다시 돌려 본다.

횟수 상한은 없다. 제자리걸음이면 멈추지 말고 접근을 바꾼다. 진짜 막다른 길이면 무엇이 막는지 알린다. 요구를 낮추거나 실패를 덮어서 끝내지 않는다.
