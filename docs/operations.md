# 운영: 환경 변수, 전환, 롤백

## 모드

| 모드 | 켜는 법 | 계정 | 엔드포인트 |
|---|---|---|---|
| 로컬 stdio | `dallopay-mcp` (`dist/stdio.js`) | 운영자 하나 | stdin/stdout |
| 단일 운영자 HTTP (v0.1 그대로) | `PUBLIC_URL` 없이 `dallopay-mcp-http` + `MCP_API_KEY` | 운영자 하나 | `POST /mcp` |
| 호스팅(여러 계정) | `PUBLIC_URL` + `AUTH_*` | 로그인한 사람마다 | `POST /mcp`, `/account`, `/approvals/:id`, `/link/:id`, `/.well-known/oauth-protected-resource/{mcp,account}`, 선택 `/mcp/legacy` |

## 환경 변수

로컬에서는 클라이언트 환경의 `DALLOPAY_ENV_FILE`이 가리키는 파일에서 읽습니다(프로세스 환경 변수가 우선). 서버에서는 서비스 변수로 직접 둡니다. 키·RPC 주소를 프롬프트나 저장소에 넣지 않습니다.

### 공통

| 변수 | 설명 |
|---|---|
| `BASE_RPC_URL`, `BASE_SEPOLIA_RPC_URL` | 체인 RPC. https(로컬 시험은 loopback http). 작업마다 체인 ID를 확인하고, 영수증 확정에는 `finalized` 블록 태그가 필요합니다. 테스트넷만 운영하면 메인넷 RPC를 비워 둡니다. |
| `ENABLE_LIVE_SEND` | 기본 `false`. 실제 전송을 허용할 때만 `true`. |
| `SENDS_PAUSED` | `true`면 이 서버의 모든 실송금과 승인을 거절(비상 정지). |
| `LEDGER_PATH` | SQLite 원장 절대 경로. 기본 `~/.dallopay-mcp/ledger.sqlite`, 컨테이너 `/data/ledger.sqlite`. |
| `RECONCILE_SECONDS` | HTTP 서버의 대조 주기(기본 60, 0이면 끔). |

### 운영자 지갑과 가맹점 (stdio, 단일 운영자 HTTP, 호스팅의 `operator` 계정)

| 변수 | 설명 |
|---|---|
| `WALLET_ADDRESS`, `PRIVATE_KEY` | 운영자 EOA. 키를 주면 주소와 같아야 합니다. |
| `MAX_TX_AMOUNT_USD`, `DAILY_LIMIT_USD` | 건당·UTC 하루 한도(스테이블코인 1개 = 명목 1 USD). 실송금에는 양수가 필요합니다. |
| `ALLOWED_RECIPIENTS` | 쉼표로 나눈 허용 주소. 비어 있으면 모든 송금과 미리보기를 거절합니다. |
| `DALLOPAY_API_KEY`, `DALLOPAY_ORIGIN`, `MERCHANT_ASSET`, `CHECKOUT_SUCCESS_URL`, `CHECKOUT_CANCEL_URL` | 운영자 가맹점. 호스팅의 다른 계정은 각자 `/account/merchant`로 넣습니다(`DALLOPAY_ORIGIN`만 공통). |
| `MCP_API_KEY`, `MCP_ALLOWED_ORIGIN`, `HOST`, `PORT` | 단일 운영자 HTTP 전용. 호스팅 모드에서는 무시하고 로그 `legacy_key_ignored`를 남깁니다. |

### 호스팅

| 변수 | 설명 |
|---|---|
| `PUBLIC_URL` | 공개 출처(경로 없이). 리소스는 `PUBLIC_URL/mcp`와 `PUBLIC_URL/account`. |
| `AUTH_ISSUER` | 토큰 발급자. PRM의 `authorization_servers`와 introspection의 `iss` 확인에 씁니다. |
| `AUTH_INTROSPECTION_URL`, `AUTH_INTROSPECTION_CLIENT_ID`, `AUTH_INTROSPECTION_CLIENT_SECRET` | RFC 7662 introspection과 이 서버의 클라이언트 자격증명(Basic). |
| `SECRETS_KEY` | 64자리 16진수. 계정별 가맹점 키와 관리 지갑 키를 봉인합니다. 바꾸면 이미 봉인된 값을 열 수 없습니다. |
| `MANAGED_WALLETS` | `true`면 계정이 서버 관리 테스트넷 지갑을 만들 수 있습니다. |
| `LEGACY_MCP_API_KEY`, `LEGACY_KEY_ON_MCP` | 옛 키를 `/mcp/legacy`에서 운영자 계정에만 유지(32자 이상). `LEGACY_KEY_ON_MCP=true`면 `/mcp`에서도 받습니다(전환 기간에만). |
| `MCP_ALLOWED_ORIGINS`, `ALLOWED_HOSTS` | 추가로 허용할 브라우저 출처와 Host 헤더(쉼표). 기본은 `PUBLIC_URL`. |
| `APPROVAL_MINUTES` | 승인 요청 유효 시간(1–60, 기본 15). |
| `TRUST_PROXY` | Railway 같은 프록시 뒤에서 `true`(속도 제한이 클라이언트 주소를 보게). |

## 로그

한 줄에 JSON 하나(stderr), 토큰·키·서명 바이트·64자리 16진수·URL 경로는 가려집니다. 이벤트: `listening`, `ledger_migrated`, `legacy_key_ignored`, `auth_refused`, `introspection_unavailable`, `reconcile`, `tool_error`.

## 스테이징 → 운영 전환 순서

운영 서버 교체, npm 게시, 메인넷 자금 이동은 각각 별도의 릴리스 결정입니다. 아래는 그 결정을 내릴 때의 순서입니다.

0. **외부 준비(달로페이 인증 서버, 외부 권한 대기)**: 리소스 `<서버>/mcp`·`<서버>/account` 등록, introspection 엔드포인트와 이 서버의 클라이언트 자격증명, 클라이언트 등록(Claude·Cursor·관리 CLI의 리다이렉트), `account:manage`와 네 MCP 권한. [design.md](design.md#막힌-의존성-외부-권한-대기).
1. **로컬 확인**: `npm ci --ignore-scripts && npm test && node scripts/smoke-pack.mjs`, `npm run staging`으로 2·3번 길을 손으로 한 번.
2. **스테이징 서비스**: Railway에 운영과 다른 서비스를 만들고 새 `/data` 볼륨, 복제본 1. 변수: `PUBLIC_URL=<스테이징 도메인>`, `AUTH_*`(인증 서버의 시험 클라이언트), 새 `SECRETS_KEY`, `ENABLE_LIVE_SEND=true`, `BASE_SEPOLIA_RPC_URL`만(메인넷 RPC 비움), `MANAGED_WALLETS=true`, `TRUST_PROXY=true`. 운영 원장과 운영자 키를 쓰지 않습니다.
3. **스테이징 검증**: `GET /healthz`, `GET /.well-known/oauth-protected-resource/mcp`, 토큰 없는 `POST /mcp`의 401과 `WWW-Authenticate`. 서로 다른 두 시험 계정으로 Claude와 Cursor 연결 → 툴 목록 → `get_account` → 잔액 → 미리보기 → Base Sepolia 승인 송금 → 영수증. 에이전트 발급·해지(다음 호출 401), `sends-pause`, 대조 로그.
4. **운영 전환 준비**: 운영 볼륨의 `/data/ledger.sqlite`를 따로 복사해 둡니다(첫 시작이 `ledger.sqlite.v1-backup-<시각>`도 만들지만 별도 사본을 권합니다). 열린 결제(`reserved`/`submitted`)가 없을 때 바꿉니다.
5. **운영 변수**: 지금의 `MCP_API_KEY` 값을 `LEGACY_MCP_API_KEY`로 옮기고 `MCP_API_KEY`는 비웁니다. `PUBLIC_URL=https://dallopay-mcp-production.up.railway.app`, `AUTH_*`, `SECRETS_KEY`, `TRUST_PROXY=true`. 운영자 지갑·한도·가맹점 변수는 그대로(운영자 계정이 계속 씁니다).
6. **배포와 확인**: 로그 `ledger_migrated`와 `listening {"mode":"hosted"}`. 운영자는 `/mcp/legacy` + 옛 키로 같은 다섯 툴과 같은 결제 기록을 봅니다. 옛 키로 `/mcp`는 401이고, 옛 키로 다른 계정의 데이터에는 닿을 수 없습니다.
7. **옛 키 정리**: 기존 연결을 OAuth로 옮긴 뒤 `LEGACY_MCP_API_KEY`를 비웁니다.

## 롤백

v0.1은 v0.2 원장을 읽지 못합니다(`sends` 표가 `sends_v1`로 바뀌어 있어 빈 원장으로 시작합니다). 그래서 순서가 중요합니다.

1. `SENDS_PAUSED=true`로 새 송금을 막고, `npm run reconcile`(또는 `dallopay-mcp-reconcile`)로 열린 결제를 정리합니다.
2. 전환 뒤에 생긴 운영자 계정의 결제를 기록해 둡니다(`/mcp/legacy`의 영수증, 또는 원장의 `payment_sends WHERE tenant='operator'`).
3. 서비스를 멈추고 `/data/ledger.sqlite`(와 `-wal`, `-shm`)를 치운 뒤 백업(`ledger.sqlite.v1-backup-<시각>` 또는 4단계의 사본)을 `ledger.sqlite`로 되돌립니다.
4. 이전 배포(v0.1)를 다시 배포하고 `MCP_API_KEY`를 되돌립니다.
5. 2에서 기록한 결제 가운데 v0.1 원장에 없는 것은 하루 한도에 들어가지 않으므로, 그날은 한도를 그만큼 낮추거나 송금을 멈춘 채 둡니다.
6. 다른 계정의 데이터(지갑 연결, 에이전트, 봉인된 가맹점 키)는 v0.1에 없습니다. 다시 전환할 때를 위해 v0.2 원장 파일을 따로 보관합니다.

`ledger 29` 테스트가 백업으로 되돌린 뒤 v0.1 행이 그대로인지 확인합니다.

## 컨테이너

```sh
docker build -t dallopay-mcp .
docker run --rm --env-file .env -e HOST=0.0.0.0 -e PORT=3000 -e LEDGER_PATH=/data/ledger.sqlite \
  -p 127.0.0.1:3000:3000 -v dallopay-data:/data dallopay-mcp
```

실송금이나 호스팅 모드에서는 `/data`가 마운트되어 있지 않으면 시작하지 않습니다. 프로세스는 `node` 사용자로 돌고 `/data`는 700입니다. 복제본은 하나만 둡니다([design.md](design.md#단일-복제본)).
