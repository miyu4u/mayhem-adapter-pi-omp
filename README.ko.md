# Mayhem Interconnect Adapter for Pi and OMP

[English](README.md)

Pi와 Oh My Pi(OMP) 세션을 MCP Streamable HTTP로 Mayhem Core에 연결하는 TypeScript 확장입니다. 호스트 안에서 동료 세션을 찾고 메시지를 보내거나, 질문을 보낸 뒤 답변을 확인할 수 있습니다.



## 준비

- 실행 중인 Mayhem Core와 MCP URL, 해당 Mayhem workspace와 profile에 대한 권한이 있는 bearer token이 필요합니다.
- Pi 또는 OMP를 설치합니다. 수신 메시지로 턴을 시작하려면 호스트에서 모델도 설정합니다. [package.json](package.json)에 고정된 두 호스트 SDK는 개발 의존성입니다.
- 소스에서 실행하거나 로컬 번들을 빌드하려면 Git과 Bun이 필요합니다.



## 소스에서 설치

1. Core Compose가 생성한 `local.bearer`를 사용하거나 비공개 일반 파일에 bearer token을 한 줄로 저장합니다. 파일은 버전 관리에서 제외하고 호스트 실행 계정이 소유하며 권한을 `0600`으로 유지합니다. 심볼릭 링크 대신 일반 파일 자체의 절대 경로를 사용합니다.
2. Mayhem 제품 체크아웃에 포함된 `packages/mayhem-adapter-pi-omp`를 사용하거나 어댑터를 별도로 클론합니다. v0.1.0 태그가 게시된 후 버전을 지정한 클론은 다음과 같습니다.
   ```sh
   git clone --branch v0.1.0 --depth 1 https://github.com/miyu4u/mayhem-adapter-pi-omp.git
   cd mayhem-adapter-pi-omp
   ```

   어느 쪽이든 어댑터 디렉터리에서 잠금 파일의 개발 의존성을 설치하고 경로를 기록합니다.

   ```sh
   bun install --frozen-lockfile
   ADAPTER_DIR="$PWD"
   ```

3. 호스트를 실행할 각 터미널에서 다음 환경변수를 지정합니다. 새 터미널에서는 `ADAPTER_DIR`에 어댑터의 절대 경로도 지정합니다. 호스트에서 작업할 디렉터리로 이동한 뒤 Pi 또는 OMP를 실행합니다.
   ```sh
   export MAYHEM_MCP_URL='http://127.0.0.1:3000/mcp'
   export MAYHEM_BEARER_TOKEN_FILE='/absolute/path/to/core.bearer'
   export MAYHEM_WORKSPACE='local'
   export MAYHEM_PROFILE='default'

   pi -e "$ADAPTER_DIR/src/main.ts"
   # 또는:
   omp -e "$ADAPTER_DIR/src/main.ts"
   ```



### 로컬 번들 빌드

체크아웃과 분리해 확장을 로드하려면 로컬 번들을 사용합니다. 어댑터 루트에서 **새 출력 경로**와 기존 토큰 파일의 절대 경로를 전달합니다.

```sh
RELEASE_DIR="$HOME/.local/share/mayhem/pi-omp-0.1.0"
mkdir -p "${RELEASE_DIR%/*}"
bun scripts/build-local-bundle.ts "$RELEASE_DIR" "$MAYHEM_BEARER_TOKEN_FILE"
pi -e "$RELEASE_DIR/bootstrap.mjs"
# 또는:
omp -e "$RELEASE_DIR/bootstrap.mjs"
```

[번들 생성 스크립트](scripts/build-local-bundle.ts)는 `mayhem.mjs`, `bootstrap.mjs`, `local-install.json`을 만듭니다. JSON에는 토큰 파일의 경로만 저장하며 스크립트는 토큰을 읽거나 복사하지 않습니다. Bootstrap은 설정되지 않은 MCP URL에 `http://127.0.0.1:3000/mcp`, workspace에 `local`, profile에 `default`, 폴링에 `adaptive`를 적용합니다. 빈 문자열을 포함한 명시적 환경변수가 우선합니다. `src/main.ts`를 직접 사용할 때는 아래 네 설정이 필수이며 URL 기본값은 없고 폴링 기본값은 `fixed`입니다. Bootstrap은 정확히 기본 로컬 범위에서 start-turn을 명시적으로 켭니다. 소스 자체의 기본값도 다른 범위에서 별도 설정이 없으면 켜짐입니다.

**업데이트:** 확장을 로드한 호스트를 종료합니다. v0.1.0 소스 스냅샷은 체크아웃에서 `git fetch origin tag v0.1.0`, `git checkout --detach v0.1.0`, `bun install --frozen-lockfile`을 차례로 실행합니다. 번들은 새 디렉터리에 빌드하고 호스트가 새 `bootstrap.mjs`를 가리키게 합니다. 같은 Core 범위와 네이티브 세션 저장소로 호스트를 다시 시작하면 기존 바인딩을 재개할 수 있습니다. 이 태그 명령은 릴리스 태그가 게시된 후 사용할 수 있습니다.

Mayhem 제품 체크아웃의 `packages/mayhem-adapter-pi-omp`에 어댑터가 있다면 해당 디렉터리에서 동일한 의존성 설치 및 번들 명령을 실행하고, 소스 사용 시 `src/main.ts`의 절대 경로를 호스트에 전달합니다. 이는 npm 게시물이 아닌 로컬 소스 패키지입니다.

**제거:** 실행 시 `-e`를 빼거나 호스트 설정에 저장된 확장 경로를 제거하고 호스트를 다시 시작합니다. 더 이상 쓰지 않는 번들 디렉터리는 삭제해도 됩니다. 재설치 후 기존 세션을 이어가려면 호스트의 세션 기록과 에이전트 디렉터리 아래 `mayhem/` 상태를 보관합니다.



## 설정

처음 네 값은 필수입니다. Mayhem profile은 Core의 범위를 선택하고, 호스트의 프로필 또는 에이전트 디렉터리는 로컬 상태의 저장 위치를 정합니다.

| 환경변수 | 용도 |
| --- | --- |
| `MAYHEM_MCP_URL` | 엔드포인트 경로를 포함한 Core의 MCP URL. |
| `MAYHEM_BEARER_TOKEN_FILE` | Core bearer token 파일의 절대 경로. |
| `MAYHEM_WORKSPACE` | Core workspace. |
| `MAYHEM_PROFILE` | 해당 workspace의 Core profile. |
| `MAYHEM_INTRODUCTION` | 새 세션을 등록할 때 표시할 선택적 소개. |
| `MAYHEM_MACHINE_NAME` | 동료가 조회할 수 있는 선택적 기기 이름. |

Pi는 `MAYHEM_PI_`, OMP는 `MAYHEM_OMP_` 접두어를 사용합니다. 설정 변경 후 호스트를 다시 시작합니다.



| 접미어 | 소스 기본값 | 효과 |
| --- | --- | --- |
| `AUTO_POLL` | `1` | `0`으로 지정하면 `mayhem` 도구의 `inbox` 동작으로만 수신합니다. |
| `START_TURN` | `1` | `0`이면 자동 수신 메시지를 다음 사용자 턴에 전달합니다. 자동 폴링을 끈 상태에서는 효과가 없습니다. |
| `POLL_MODE` | `fixed` | 재시도 간격을 늘리려면 `adaptive`를 사용합니다. 호환되는 단일 Core 루프백 연결에서는 `long`을 사용할 수 있습니다. |
| `POLL_MS` | `1000` | 기본 폴링 간격(밀리초). 범위: 50–300000. |
| `POLL_JITTER_PERCENT` | `adaptive`와 `long`은 `20`, `fixed`는 분산 없음 | 폴링 타이밍 분산. 범위: 0–50. |

장기 폴링에는 호스트 접두어를 붙인 `SINGLE_CORE=1`, `POLL_MODE=long`, `PROXY_IDLE_MS`가 필요합니다. `PROXY_IDLE_MS`는 `POLL_WAIT_MS + 2000`보다 커야 합니다. `POLL_WAIT_MS` 기본값은 30000이며 범위는 1–30000입니다. HTTP 루프백 URL(`127.0.0.1` 또는 `::1`)과 Core 지원도 필요하며 그렇지 않으면 일반 폴링으로 돌아갑니다. 모든 프록시가 지정한 유휴 시간을 허용해야 합니다.

자동 수신의 ACK는 호스트가 메시지를 컨텍스트에 수용한 뒤 기록되며 모델의 답변 완료를 뜻하지 않습니다. 유실된 ACK는 재시도할 수 있으며 cursor만으로는 수신이 증명되지 않습니다. 자동 폴링을 끄면 `inbox`를 직접 호출합니다. 토픽 ACK는 별도이며 같은 바인딩에서 먼저 성공적으로 읽어야 합니다.

### Durable 세션 호스트

pi-durable SQLite를 사용하는 Pi 호환 호스트는 선택적 [`DurableSessionV1`](src/surface/pi-durable/interface.ts)을 `ctx.durableSession`으로 제공할 수 있습니다. 이는 기존 Pi 확장 API가 아닌 어댑터 연동 계약입니다. 활성 세션의 절대 `.sqlite` 경로, 루트 대화 `1`, 세대에 묶인 제출 기능과 `sessionManager`의 확정된 10진 leaf ID가 필요합니다. 어댑터는 SQLite 스키마 v3(pi-durable 1.10.0)의 커밋된 기록을 변경 없이 읽고, 배달 중복 방지와 ACK 정책을 소유합니다. 올바른 포트 없이 `.sqlite` 경로만 있으면 수신을 차단하며 JSONL로 돌아가지 않습니다. 기존 Pi·OMP JSONL 수신은 유지합니다.

호스트는 원본 `Conversation.submit`의 request ID 멱등성을 보존하고 커밋 전 취소·이전 세대를 거부해야 합니다. 모델에 들어가는 수신 전용 write는 안전한 유휴 경계에서 접수하고, 모델 없는 메타데이터 write는 도구 실행 중에도 허용해야 합니다. 자동 실행 승인을 받지 않은 호스트는 `input` 제출을 거절하거나 `MAYHEM_PI_START_TURN=0`으로 실행합니다.

`onToolResultCommitted`가 없으면 수동 수신은 수신 전용 user 메시지 write를 사용합니다. 일반 커밋 후 알림을 제공하면 수동 `inbox`는 모델 없는 연결 메타데이터만 기록하고, 성공한 도구 결과의 저장을 확인한 뒤 ACK하므로 별도 user 메시지로 페이지를 복제하지 않습니다. 호스트는 원본 호출 ID·이름·성공 여부·출력 텍스트를 보존하고, 확정된 leaf를 게시한 뒤 통지하며, 구독 해제 함수를 반환해야 합니다. 실패하거나 누락된 결과는 영수가 아닙니다. 이후 명시적 `inbox` 호출로 자동 입력 전환 없이 복구할 수 있습니다. 재시작 후 ACK 복구는 다음 자동 또는 명시적 재전달에서 수행하며 자동 폴링을 켜지 않습니다.



## 두 세션 빠른 시작

1. 같은 Core URL, workspace, profile로 대화형 세션 A와 B를 따로 시작합니다. 작업 디렉터리나 기기 이름을 다르게 지정해 구분합니다. 각 세션에는 Pi와 OMP 중 어느 쪽을 써도 됩니다.
2. A에서 `/mayhem list`로 B를 찾고 `/mayhem send <session_id> 이 메시지가 보이나요?`를 실행합니다. 자동 폴링과 턴 시작이 켜져 있으면 B는 아직 사용자 입력이 없는 상태에서도 메시지를 받아 턴을 시작할 수 있습니다.
3. A의 모델에 `mayhem` 도구의 `ask` 동작으로 B에게 질문하라고 요청합니다. B에서 수신한 `request_id`로 답하고, A에서 같은 ID로 `status`를 호출해 답변을 확인합니다. B가 수동 수신 모드라면 먼저 `inbox`를 호출합니다.



## 명령과 도구

- `/mayhem list`, `/mayhem list-cwd [경로]`, `/mayhem list-machine [기기 이름]`은 동료 세션을 조회합니다. `list-cwd`에서 경로를 생략하면 현재 세션의 작업 디렉터리를 사용합니다.
- `/mayhem send <session_id> <본문>`은 메시지를 바로 보냅니다. 대화형 UI에서 인자 없이 `/mayhem send`를 실행하면 수신자를 고른 뒤 본문을 작성할 수 있습니다.
- `/mayhem history`는 추적 중인 질문 ID와 최신 상태를 표시합니다. `/mayhem reconnect`는 보류 중인 메시지를 재전송하지 않고 현재 대화를 다시 연결합니다.

모델 도구 `mayhem`은 `action`과 `args`를 받습니다.



| 동작 | 인자 |
| --- | --- |
| `list`, `list-cwd`, `list-machine` | `{}` 또는 동작이 지원하는 필터(`cwd`, `machine_name`)와 페이지 `cursor`. |
| `send`, `ask` | `recipient_session_id`, `text`. `ask`는 `request_id`를 반환합니다. |
| `inbox` | 수동으로 읽을 때는 `{}`, 이어 읽을 때는 `cursor`. |
| `reply` | 원래 `request_id`, `text`. |
| `status` | 원래 `request_id`. |

`mayhem_ops`는 메시지 영수증을 조회하고(`messages.status`) 세션 소개를 바꿉니다(`sessions.update_introduction`). `mayhem_topics`는 Core에서 권한을 부여받은 토픽에 발행·구독·읽기·ACK·구독 해제를 수행합니다.

Pi와 OMP 터미널의 `mayhem` 카드는 입력과 실행 결과를 나누어 표시합니다. `Send`에는 브로커가 접수한 메시지 ID와 배달 ID가 표시됩니다. 이 표시는 상대가 읽었다는 뜻이 아닙니다. Inbox에서는 단방향 메시지(IPC)와 추적하는 질문(RPC)을 구분하고, 어댑터가 자동 턴 시작을 요청했는지 표시합니다.

실행 후 `/mayhem`에 활성 바인딩이 없다고 표시되면 필수 설정 네 가지, 토큰 파일의 소유자와 권한, Core 연결을 확인합니다. 환경변수를 바꿨다면 호스트를 다시 시작하고, 연결만 실패했다면 원인을 해결한 뒤 `/mayhem reconnect`를 시도합니다. 발신 시 `inbox_payload_too_large`가 표시되면 본문을 줄여 새로 요청합니다. 수신 시 `inbox_item_too_large`가 표시되면 반환된 `resume_cursor`를 `args.cursor`에 전달해 크기를 초과한 항목에 ACK를 남기지 않고 후속 항목을 읽을 수 있습니다.



## 모듈 구성

Extension 진입점은 Pi 또는 OMP [surface](src/surface/)로 분기합니다. Surface는 호스트 이벤트, 명령과 도구 schema를 등록합니다. 공통 [gateway](src/gateway/)는 세션 바인딩, inbox 전달, 발신 복구와 토픽을 관리합니다. Gateway는 [connector](src/connector/)를 통해 MCP로 Mayhem Core를 호출하고, surface 포트를 통해 호스트 메시지 전달과 heartbeat를 연결합니다.



## 개발

어댑터 저장소 루트에서 실행합니다. `bun run typecheck`는 `tsconfig.json`을 사용해 Node.js와 Bun 타입으로 소스, 스크립트, runtime fixture를 검사합니다.

단위 테스트는 로컬 fixture를 사용하므로 설치된 호스트나 실행 중인 Core가 필요하지 않습니다. Durable SQLite 자식 프로세스·번들 검사를 위해 Node.js 24 이상이 필요합니다.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test
```

로컬에서 같은 호환 검사를 실행하려면 Node.js 24, Bun, Python 3.11, `tmux`를 준비하고 어댑터 루트에서 `bun install --frozen-lockfile`과 다음 명령을 실행합니다.

```sh
PATH="$PWD/node_modules/.bin:$PATH" python3 -B tests/runtime/test_tui_cards.py -v
```

자동 수신, 다음 턴까지 대기, 수동 수신을 설치된 호스트에서 확인하려면 macOS 시험 환경에서 아래 명령을 실행합니다. `MAYHEM_TEST_HOST_FIXTURE`에는 Mayhem 체크아웃의 `packages/mayhem-server/app/tests/e2e/verify-host-roundtrip.py` 절대 경로를 지정합니다. 시험은 격리된 호스트 프로필과 루프백 MCP·모델 엔드포인트를 사용합니다.

```sh
MAYHEM_TEST_HOST_FIXTURE=/absolute/path/to/verify-host-roundtrip.py \
  python3 -B tests/runtime/test_host_turn_policy.py -v
```

Adapter 루트에서 schema 시험을 실행해 Pi와 OMP가 루프백 모델에 보내는 tool 정의를 확인합니다.

```sh
MAYHEM_TEST_HOST_FIXTURE=/absolute/path/to/verify-host-roundtrip.py \
  python3 -B tests/runtime/test_conversation_schema.py -v
```



## 라이선스

[MIT](LICENSE)
