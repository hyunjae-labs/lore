# lore

**AI와 나눈 지난 대화를 전부 찾아 줍니다.** Claude Code, OpenAI Codex CLI, Google Antigravity CLI(`agy`)에서 나눈 대화를 프로젝트와 세션을 가리지 않고 한 번에 찾습니다.

[English README](README.md) · [변경 기록](CHANGELOG.ko.md)

```
나: 지난주에 로그인 구조 바꾸는 얘기 했었는데 어떻게 하기로 했지?

Claude: [lore로 검색] 관련 대화 3개를 찾았어요.
        3월 15일 my-webapp 프로젝트에서 이렇게 정하셨어요...
```

**기술:** TypeScript · MCP(stdio) · SQLite + sqlite-vec + FTS5 · ONNX Runtime · RRF 하이브리드 검색

## 무엇이 좋은가

- **뜻으로도, 낱말로도 찾습니다.** 정확한 표현이 기억나지 않아도 찾고, 파일 이름이나 오류 문구는 글자 그대로 찾습니다.
- **모두 내 컴퓨터 안에서 합니다.** API 키가 필요 없고, 대화 내용이 밖으로 나가지 않습니다. 인터넷은 처음에 프로그램과 검색 모델을 받을 때 씁니다.
- **세 가지 도구의 대화를 함께 찾습니다.** 하나만 골라서 찾을 수도 있습니다.
- **알아서 쌓입니다.** Claude Code 플러그인으로 설치하면 세션이 끝날 때 새 대화를 뒤에서 정리해 둡니다.
- **원래 파일이 지워져도 남습니다.** Claude Code는 30일이 지난 대화 파일을 지웁니다(기본 설정). lore가 한 번 색인한 대화는 그 뒤에도 찾을 수 있습니다.
- **한국어를 잘 찾습니다.** 한국어, 영어, 일본어, 중국어를 비롯해 100개가 넘는 언어를 지원합니다.
- **빼고 싶은 프로젝트는 뺄 수 있습니다.** 기본은 전부 포함입니다.

## 구조

<img src="docs/architecture-ko.png" width="520" alt="세 도구의 대화를 getlore index가 청크로 자르고 ONNX Runtime으로 임베딩해 SQLite에 저장하고, Claude Code가 MCP 서버로 검색하는 구조">

| 구성 요소 | 하는 일 | 기술 |
|---|---|---|
| MCP 서버 | `search`, `get_context` 등 도구 6개 제공 | TypeScript, MCP SDK, stdio |
| 색인기 | 새로 붙은 대화만 읽어 턴 단위로 자르고 저장 | Node.js 별도 프로세스 |
| 임베딩 | 글을 384차원 벡터로 변환 | Transformers.js, ONNX Runtime, granite-embedding-97m |
| 저장소 | 원문, 벡터, 낱말 색인을 파일 하나에 보관 | SQLite, sqlite-vec, FTS5 |
| `SessionEnd` 훅 | 세션이 끝나면 색인 시작 | Claude Code 플러그인 |

검색은 벡터와 낱말 두 길로 찾아 순위를 합칩니다.

<img src="docs/search-ko.png" width="520" alt="질문을 벡터 검색과 BM25 낱말 검색으로 찾고, IDF로 거르고, RRF로 순위를 합치는 과정">

- **임베딩 모델:** 다섯 개를 실제 대화로 비교해 골랐습니다. 전에 쓰던 e5-small은 512토큰까지만 읽어 청크의 약 69%가 잘렸고, 지금 모델은 2,048토큰까지 읽습니다. 정답 대화가 상위 5개 안에 나온 비율이 68%에서 82%로 올랐습니다(6,000청크, 질문 34개, 2026년 11월).
- **낱말 검색:** 흔한 말만 맞은 결과는 IDF로 뺍니다. 드문 낱말이 든 한국어 질문 200개에서 상위 10개 적중이 175개에서 189개로 늘었습니다.
- **모델 교체:** 원본 파일이 지워진 대화도 지키려고, DB에 남은 원문으로 벡터를 다시 만들어 트랜잭션 하나로 바꿉니다. 그동안 검색은 계속됩니다.

자세한 이야기는 [블로그 글](https://hyunjae-labs.github.io/posts/lore/)에 있습니다.

## 설치

Claude Code에서 플러그인으로 설치합니다.

```
/plugin marketplace add hyunjae-labs/clauder
/plugin install lore@clauder
/reload-plugins
```

Node.js 20 이상이 필요합니다. 플러그인 없이 검색 도구(MCP)만 쓰려면 터미널에서 이렇게 합니다.

```bash
claude mcp add -s user lore -- npx -y getlore@latest   # Claude Code
codex mcp add lore -- npx -y getlore@latest            # Codex CLI
agy mcp add lore npx -y getlore@latest                 # Antigravity CLI
```

## 처음 한 번

1. Claude에게 **"lore로 지난 대화 색인해 줘"** 라고 말합니다. 뒤에서 돌아가니 하던 일을 계속해도 됩니다. 처음에는 검색 모델(약 400MB)을 받습니다.
2. 그다음부터는 평소 말로 물어봅니다.

> 결제 오류 그때 어떻게 고쳤지? · 이 라이브러리 안 쓰기로 한 이유가 뭐였어? · DB 옮기는 얘기 어느 프로젝트에서 했지?

보고 싶지 않은 프로젝트는 "이 프로젝트는 lore에서 빼 줘"라고 하면 됩니다.

## 도구

| 도구 | 하는 일 |
|---|---|
| `search` | 뜻과 낱말로 대화를 찾습니다 |
| `get_context` | 찾은 대화의 앞뒤를 더 보여 줍니다 |
| `list_sessions` | 프로젝트별 세션 목록을 봅니다 |
| `index` | 새 대화를 뒤에서 색인합니다. 남아 있는 대화 파일을 모두 다시 읽거나, 멈출 수도 있습니다 |
| `status` | 진행 상황과 남은 시간을 봅니다 |
| `manage_projects` | 프로젝트를 빼거나 다시 넣습니다 |

## 알아 둘 것

- 색인은 `~/.lore/lore.db` 파일 하나에 저장됩니다. 원래 대화 파일은 읽기만 하고 바꾸지 않습니다.
- 색인에서 대화가 지워지는 것은 프로젝트를 뺄 때뿐입니다. 프로젝트를 빼거나 `lore.db`를 지우면, 원래 파일이 이미 없는 대화는 되찾을 수 없습니다.
- 검색은 Apple Silicon 맥에서 0.02~0.03초 걸립니다. 켠 뒤 첫 검색과 한동안 쉬었다가 하는 검색은 모델을 불러오느라 1~5초 걸립니다.
- 검색하거나 색인하는 동안에는 메모리를 2GB쯤 씁니다. 5분 쉬면 모델을 내려놓아 세션 하나에 0.1GB도 쓰지 않습니다.

## scribe와 함께 쓰기

[scribe](https://github.com/hyunjae-labs/scribe/blob/main/README.ko.md)는 대화에서 나온 규칙과 결정을 짧은 노트로 남깁니다. lore는 대화 자체를 찾습니다. 지금 규칙이 궁금하면 scribe, 왜 그렇게 정했는지가 궁금하면 lore입니다.

## 더 보기

검색 모델 바꾸기, 설정값, 문제 해결, 만든 원리는 [영어 README](README.md)에 있습니다.

Claude가 스킬을 읽고 실제로 어떻게 하는지는 [`evals/`](evals/README.md)(영어)에서 잽니다. 실제로 겪은 상황마다 Claude Code 세션을 띄워 끝까지 시켜 보고, 그 결과도 함께 적어 둡니다.

MIT 라이선스입니다.
