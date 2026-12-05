# DalloPay MCP

달로페이 가맹점 결제 링크를 만들고, 정책 안에서 스테이블코인을 보내고, 잔액과 영수증을 읽는 MCP 서버입니다. 버전 0.2.0. [English](README.en.md)

> **지금 상태 (2026-12-05)**
> - npm 레지스트리에는 아직 공개되지 않았습니다. 아래 명령은 GitHub의 고정 커밋을 씁니다(Windows에서 검증한 커밋 `7ff1b53377f17f39de121b8536df45a57d22d697`).
> - `https://dallopay-mcp-production.up.railway.app/mcp`는 아직 v0.1(운영자 한 명, 공유 키)입니다. 여러 계정 모드는 이 저장소에 구현되어 있고, 운영 서버 전환은 달로페이 인증 서버 연동 뒤 별도 릴리스입니다. 그 전까지 2·3번 길은 `npm run staging`(내 PC의 시험 체인)에서 그대로 해 볼 수 있습니다.
> - 서버가 관리하는 지갑은 테스트넷 전용입니다. 메인넷 송금은 내 지갑이 직접 서명할 때만 됩니다.

## 어떻게 연결할까요?

| | [1. 내 PC에서 실행](#1-내-pc에서-실행) | [2. 호스팅 서버에 내 계정 연결](#2-호스팅-서버에-내-계정-연결) | [3. 내 가맹점에 무인 에이전트 연결](#3-내-가맹점에-무인-에이전트-연결) |
|---|---|---|---|
| 누구에게 | 내 지갑 하나를 내 PC의 Claude·Cursor에서 쓰는 사람 | 공유 서버에 내 계정으로 로그인하는 개인·가맹점 | 사람 없이 도는 에이전트(봇, 백엔드) |
| 연결 | stdio (`npx`) | Streamable HTTP + 브라우저 로그인(OAuth) | Streamable HTTP + 에이전트 자격증명(`dpa_…`) |
| 키는 어디에 | 내 PC의 환경 파일 | 내 지갑 앱(서버는 키를 받지 않음) | 테스트넷: 서버가 계정별로 봉인 / 메인넷: 불가 |
| 송금 승인 | 환경 파일의 한도·허용 목록 | 결제마다 내 지갑 서명 | 소유자가 정한 한도 안에서 위임 |
| 끊는 법 | 설정에서 항목 삭제 | 클라이언트 연결 해제, `sends-pause` | `agent-revoke` → 다음 호출부터 401 |

**MCP 서버에 연결하기 vs LLM API에 MCP 클라이언트 붙이기.** 1·2번은 Claude Desktop·Cursor 같은 *앱*이 MCP 서버에 연결하는 방식이라 로그인과 승인 화면을 사람이 봅니다. 3번은 OpenAI Responses API나 내 백엔드가 서버를 부르는 방식이라 화면 앞에 사람이 없으므로, 소유자가 미리 정한 권한·한도·만료가 있는 에이전트 자격증명만 씁니다. 모델의 답, 도구 인자(`isApproved` 같은 것), 클라이언트의 확인 창은 어느 쪽에서도 송금 승인이 아닙니다.

## 1. 내 PC에서 실행

Node.js 24.12 이상이 필요합니다. 빈 환경 파일로도 툴 목록과 첫 호출이 됩니다.

**Windows** — Claude Desktop(`%APPDATA%\Claude\claude_desktop_config.json`)과 Cursor(`%USERPROFILE%\.cursor\mcp.json` 또는 프로젝트의 `.cursor\mcp.json`)에 같은 블록을 넣습니다. 환경 파일 경로만 바꾸세요. 이미 `mcpServers`가 있으면 그 안에 `dallopay` 항목만 합칩니다.

```json
{
  "mcpServers": {
    "dallopay": {
      "command": "cmd.exe",
      "args": ["/d", "/c", "npx", "-y", "github:Xx1132/dallopay-mcp#7ff1b53377f17f39de121b8536df45a57d22d697"],
      "env": { "DALLOPAY_ENV_FILE": "C:\\DalloPay\\dallopay.env" }
    }
  }
}
```

**macOS·Linux**는 `"command": "npx"`, `"args": ["-y", "github:Xx1132/dallopay-mcp#7ff1b53377f17f39de121b8536df45a57d22d697"]`입니다. 첫 실행은 내려받기 때문에 40초쯤 걸립니다(이 저장소의 Windows PC, 빈 npm 캐시에서 42~48초).

환경 파일은 [.env.example](.env.example)을 복사해 만듭니다. 잔액만 읽으려면 `BASE_SEPOLIA_RPC_URL`(또는 `BASE_RPC_URL`)만, 미리보기까지는 `WALLET_ADDRESS`·한도·`ALLOWED_RECIPIENTS`를, 실제 송금까지는 `PRIVATE_KEY`와 `ENABLE_LIVE_SEND=true`를 더합니다. 키는 이 파일에만 두고 채팅이나 도구 인자에 넣지 마세요. 변수 표는 [docs/operations.md](docs/operations.md#환경-변수).

**첫 호출** — 앱을 다시 시작하고 "DalloPay에서 지원하는 체인과 토큰을 보여 줘"라고 하면 `get_supported_chains_and_tokens`가 불립니다. 빈 환경 파일에서의 실제 응답:

```json
[{"asset":"base:usdc","chain":"Base","chain_id":8453,"token":"USDC","contract":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","decimals":6,"testnet":false,"rpc_configured":false,"live_send_enabled":false,"merchant_checkout_enabled":false},
 {"asset":"base-sepolia-tusdt","chain":"Base Sepolia","chain_id":84532,"token":"tUSDT","contract":"0xeabe91b8f305f4ebf01565d0c09350eaecb6df8a","decimals":6,"testnet":true,"rpc_configured":false,"live_send_enabled":false,"merchant_checkout_enabled":false}]
```

지갑 없이 `send_payment`를 부르면 `{"code":"NO_WALLET","message":"Configure a wallet to simulate or send."}`입니다. 이 모드는 툴 다섯 개(v0.1과 같은 이름·입력)만 보입니다.

**끊는 법** — 설정에서 `dallopay` 항목을 지우고 앱을 다시 시작합니다. 송금만 멈추려면 환경 파일에 `SENDS_PAUSED=true`(또는 `ENABLE_LIVE_SEND=false`), 키를 거두려면 `PRIVATE_KEY`를 지웁니다.

## 2. 호스팅 서버에 내 계정 연결

서버가 운영자 키를 나눠 주지 않습니다. 각자 브라우저에서 로그인하고, 토큰은 그 서버의 `/mcp` 전용으로 발급됩니다(OAuth 2.1, PKCE S256, RFC 8707 `resource`). 서버는 연결마다 계정을 확인하므로 다른 사람의 지갑·결제 요청·한도·가맹점 정보는 보이지도 바뀌지도 않습니다.

**클라이언트 등록** (`<서버>`는 서버 운영자가 알려 주는 주소)

- Claude Desktop·claude.ai: 설정 › 커넥터 › 사용자 지정 커넥터 추가 › URL `https://<서버>/mcp`. 추가하면 브라우저 로그인이 열립니다.
- Cursor (`mcp.json`): `{"mcpServers":{"dallopay":{"url":"https://<서버>/mcp"}}}`. 처음 쓸 때 로그인 창이 열립니다.
- Windsurf(지금은 Devin Desktop 문서): MCP 설정에 `{"mcpServers":{"dallopay":{"url":"https://<서버>/mcp"}}}`.
- 일반 SDK: TypeScript `new StreamableHTTPClientTransport(new URL("https://<서버>/mcp"), { authProvider })`, Python `streamablehttp_client("https://<서버>/mcp", auth=...)`.

토큰에 든 권한만 툴로 보입니다(`balance:read` → 잔액·영수증, `payments:simulate` → 미리보기, `payments:send` → 실제 송금 요청, `invoices:create` → 결제 링크). 더 큰 권한이 필요한 호출은 `403 insufficient_scope`로 다시 로그인을 요청합니다.

**첫 호출** — `get_account`는 이 연결이 어느 계정인지, 권한, 지갑마다 종류와 서명 방식을 보여 줍니다. 처음에는 `"wallets": []`입니다. 주소를 주면 잔액은 바로 읽힙니다: `get_balance {"asset":"base-sepolia-tusdt","address":"0x…"}` → `{"asset":"base-sepolia-tusdt","address":"0x…","amount":"100","raw_amount":"100000000"}`.

**내 지갑 연결과 한도** — 계정 관리는 MCP 툴이 아니라 소유자 전용 `/account` API입니다(에이전트가 자기 한도를 올리거나 수신자를 더할 수 없게). 관리 CLI가 브라우저 로그인 뒤 그 API를 부르고, 토큰은 그 프로세스 안에만 있습니다.

```powershell
$env:DALLOPAY_SERVER = "https://<서버>"
$env:DALLOPAY_CLIENT_ID = "<서버 운영자가 알려 준 CLI 클라이언트 ID>"
$cli = "github:Xx1132/dallopay-mcp#7ff1b53377f17f39de121b8536df45a57d22d697"
npx -y -p $cli dallopay-mcp-account link-wallet 0x내지갑주소 --label "내 지갑" --approver
```

출력의 `link_url`을 지갑 확장 프로그램이 있는 브라우저에서 열고 메시지에 서명하면, 그 지갑이 내 계정의 `external` 지갑(그리고 결제 승인 지갑)이 됩니다. 주소만으로 서명 권한을 추정하지 않습니다: 서명으로 증명한 지갑만 송금에 쓰고, 그냥 등록한 주소(`watch-wallet`)는 읽기 전용입니다. 달로페이 웹의 내장 지갑(스마트 계정)도 여기서는 읽기 전용으로만 등록됩니다. 이어서 한도를 정합니다.

```powershell
npx -y -p $cli dallopay-mcp-account policy <wallet_id> --per-tx 5 --daily 20 --asset base-sepolia-tusdt --recipient 0x받는주소
```

**미리보기와 송금** — `send_payment`는 기본이 `dry_run: true`라 서명·전송·예산 사용 없이 네트워크, 토큰 계약, 보내는/받는 지갑, 정확한 금액, 예상 수수료(못 구하면 그 이유)를 보여 줍니다(3번의 실제 응답 참고). `dry_run: false`와 `idempotency_key`를 주면 `status: "awaiting_approval"`과 `approval_url`이 옵니다. 그 주소를 열면 서버의 신뢰 화면이 받는 주소·금액·네트워크·만료를 보여 주고, 내 지갑이 결제를 직접 보내거나(external 지갑) EIP-712 승인에 서명합니다(서버 관리 테스트넷 지갑). 승인은 계정·지갑·체인·토큰·정수 금액·받는 주소·만료·요청 ID에 묶여서, 승인 뒤 무엇이든 바뀌면 거절됩니다. 결과는 `get_payment_request`나 `get_payment_receipt`로 확인합니다.

**끊는 법** — 클라이언트에서 커넥터를 지우거나 인증 서버의 연결된 앱 화면에서 해지합니다(다음 호출부터 401). 모든 송금을 즉시 멈추려면 `npx -y -p $cli dallopay-mcp-account sends-pause`, 다시 열려면 `sends-resume`.

## 3. 내 가맹점에 무인 에이전트 연결

소유자가 한 번 로그인해 자격증명을 만들고, 에이전트에는 그 자격증명만 줍니다. 자격증명에는 권한·지갑·건당/하루 한도·만료가 정해져 있고 한 번만 보입니다. 서버는 해시만 저장하고 인증 서버에 보내지 않습니다.

```powershell
$env:DALLOPAY_SERVER = "https://<서버>"
$env:DALLOPAY_CLIENT_ID = "<CLI 클라이언트 ID>"
$cli = "github:Xx1132/dallopay-mcp#7ff1b53377f17f39de121b8536df45a57d22d697"
$env:DALLOPAY_MERCHANT_API_KEY = "<달로페이 비즈니스 › 개발자 탭의 가맹점 API 키>"
npx -y -p $cli dallopay-mcp-account merchant-set --asset base-sepolia-tusdt --success-url https://shop.example/paid --cancel-url https://shop.example/cancel
Remove-Item Env:DALLOPAY_MERCHANT_API_KEY
npx -y -p $cli dallopay-mcp-account agent-create --name "주문 봇" --permission invoices:create --permission balance:read --days 30
```

가맹점 키는 환경 변수로만 받고(명령줄 인자로는 받지 않음) 계정별로 봉인해 저장합니다. 화면과 API는 키를 다시 보여 주지 않습니다. `agent-create`의 `credential`(`dpa_…`)을 에이전트의 비밀 저장소에 넣습니다. 테스트넷에서 에이전트가 직접 보내게 하려면 `managed-wallet`으로 서버 관리 지갑을 만들고 `policy`를 정한 뒤 `--permission payments:send --wallet <id> --per-tx 1 --daily 3 --delegated`를 더합니다. 에이전트 한도는 지갑 한도 안의 하위 한도라, 여러 에이전트가 같은 지갑의 하루 한도를 함께 씁니다.

**에이전트 설정**

- Cursor·일반 HTTP 클라이언트: `{"mcpServers":{"dallopay":{"url":"https://<서버>/mcp","headers":{"Authorization":"Bearer ${env:DALLOPAY_AGENT_CREDENTIAL}"}}}}`
- OpenAI Responses API (서버 쪽 코드가 환경 변수로 채움. JSON 안의 자리표시자는 자동으로 바뀌지 않습니다):
  ```json
  {"type": "mcp", "server_label": "dallopay", "server_url": "https://<서버>/mcp",
   "headers": {"Authorization": "Bearer <DALLOPAY_AGENT_CREDENTIAL>"},
   "allowed_tools": ["create_payment_link", "get_payment_receipt"], "require_approval": "never"}
  ```
- Python SDK: `streamablehttp_client(url, headers={"Authorization": "Bearer " + os.environ["DALLOPAY_AGENT_CREDENTIAL"]})`

**첫 호출** — `create_payment_link {"asset":"base-sepolia-tusdt","amount":"12.5","external_reference":"order-2026-12-05-0001"}` → `{"checkout_url":"https://…","external_reference":"order-2026-12-05-0001","asset":"base-sepolia-tusdt","testnet":true,"amount_units":"12500000"}`. 같은 참조로 다시 부르면 같은 링크가 오고, 다른 금액이면 `IDEMPOTENCY_CONFLICT`입니다. 참조는 계정마다 따로라 다른 가맹점의 같은 주문 번호와 섞이지 않습니다. 가맹점 서버의 오류는 `MERCHANT_REJECTED`와 HTTP 상태·오류 코드만 전하고, 그쪽의 문장은 모델에게 넘기지 않습니다.

위임 송금 에이전트의 미리보기 실제 응답(로컬 스테이징, 지갑 하루 5 · 에이전트 하루 3):

```json
{"asset":"base-sepolia-tusdt","sender":"0xb44B…DF50","recipient":"0xbE47…D132","amount":"0.5",
 "dry_run":true,"status":"simulated","network":"Base Sepolia","chain_id":84532,"testnet":true,"token":"tUSDT",
 "token_contract":"0xeabe91b8f305f4ebf01565d0c09350eaecb6df8a","amount_units":"500000",
 "sender_wallet":{"wallet_id":"w_demo","kind":"managed","label":"demo managed"},
 "network_fee":{"gas":"52269","max_fee_per_gas_wei":"2200000000","max_fee_eth":"0.0001149918"},
 "approval_required":false,"policy_version":"w_demo:v2","daily_remaining":"3"}
```

허용 목록 밖이면 `RECIPIENT_DENIED`, 에이전트 한도를 넘으면 `AGENT_MAX_TX_AMOUNT_USD`, 같은 `idempotency_key`로 다시 보내면 같은 거래 해시가 돌아옵니다(두 번 보내지 않음).

**끊는 법** — `npx -y -p $cli dallopay-mcp-account agent-revoke <agent_id>` → 그 자격증명의 다음 호출은 `401` `WWW-Authenticate: Bearer error="invalid_token"`입니다. 잠시 멈추기는 `agent-pause` / `agent-resume`.

## 개인과 가맹점이 할 수 있는 것

| | 개인(가맹점 아님) | 가맹점 |
|---|---|---|
| 지원 자산·잔액·영수증 읽기 | ✓ | ✓ |
| 송금 미리보기 | ✓ 내 지갑을 연결하고 한도를 정한 뒤 | ✓ |
| 송금 | 내 지갑이 결제마다 직접 서명 | 같음 + 테스트넷 위임 에이전트 |
| 결제 링크 만들기 | — 가맹점 API 키가 필요 | ✓ 계정의 가맹점 키로 |
| 에이전트 자격증명 | ✓ 읽기·미리보기·승인 요청용 | ✓ |

## 툴

| 툴 | 권한 | 부작용 |
|---|---|---|
| `get_supported_chains_and_tokens` | 연결만 되면 | 없음 |
| `get_account` (호스팅) | 연결만 되면 | 없음 |
| `get_balance` | `balance:read` | 없음 |
| `send_payment` | 미리보기 `payments:simulate`, 실송금 `payments:send` | 미리보기: 없음 / 실송금: 승인 요청, 또는 위임 한도 안에서 전송 |
| `get_payment_request` (호스팅) | `payments:simulate` | 없음 |
| `get_payment_receipt` | `balance:read` | 없음 |
| `create_payment_link` | `invoices:create` | 달로페이에 결제 의도 생성 |

입력·출력·오류 코드·예시는 [docs/tools.md](docs/tools.md). 원래 다섯 툴의 이름과 입력은 v0.1과 같고, 호스팅에서만 선택 입력 `wallet_id`가 더해졌습니다.

## 문서

- [docs/design.md](docs/design.md) — 설계 결정, 발견한 문제와 고친 곳, 결제 상태 기계, 원장 마이그레이션
- [docs/security.md](docs/security.md) — 신뢰 경계별 검토, 해결한 문제, 남은 위험
- [docs/compatibility.md](docs/compatibility.md) — 클라이언트별 연결 방법과 검증 근거
- [docs/operations.md](docs/operations.md) — 환경 변수, 스테이징 → 운영 전환, 롤백, 사고 대응

## 개발

```powershell
npm ci --ignore-scripts                  # Windows: @foundry-rs/anvil의 postinstall이 cmd.exe에서 실패해서. 바이너리는 선택 의존성으로 받습니다
npm run typecheck
npm test                                 # 컴파일 + 41개 테스트 (로컬 Anvil 체인, 시험용 인증 서버)
node scripts/smoke-pack.mjs              # npm pack → 깨끗한 설치 → stdio·HTTP·호스팅 프로세스
node scripts/smoke-npx.mjs <커밋 SHA>     # 푸시된 커밋을 GitHub 고정 설치로 실행
npm run staging                          # 내 PC의 시험 체인 + 시험 인증 서버 + 호스팅 서버
```

`dist/`는 커밋되어 있고 CI가 소스와 같은지 확인합니다. GitHub 설치가 사용자 PC에서 빌드하지 않게 하려는 것입니다(빌드 스크립트가 있으면 npm이 devDependencies까지 설치하고, anvil의 postinstall이 Windows에서 실패합니다).
