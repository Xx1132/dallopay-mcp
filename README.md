# DalloPay MCP

달로페이 가맹점 결제 링크를 만들고 지정한 에이전트 지갑에서 스테이블코인을 보낸다. Claude Desktop, Cursor, Windsurf 등 로컬 클라이언트는 stdio로, 원격 클라이언트는 Bearer 인증을 사용하는 Streamable HTTP `POST /mcp`로 접속한다. Node.js 24.12 이상이 필요하다. 두 진입점은 동일한 툴·서명·정책·원장을 사용한다.

## GitHub에서 바로 실행

`npx -y github:Xx1132/dallopay-mcp`는 공개 저장소에 포함된 빌드로 stdio 서버를 시작한다. 재현 가능한 설치에는 저장소 주소 뒤에 `#커밋SHA`를 붙인다. npm 레지스트리에서 설치하는 패키지 이름은 `dallopay-mcp`다.

## Windows에서 바로 연결

소스 ZIP을 `C:\DalloPay\dallopay-mcp`에 풀고 PowerShell에서 실행한다.

```powershell
cd C:\DalloPay\dallopay-mcp
npm ci
npm run build
Copy-Item .env.example .env
```

Claude Desktop 설정 파일의 기본 위치는 `%APPDATA%\Claude\claude_desktop_config.json`이다. Cursor는 MCP 설정 또는 프로젝트의 `.cursor/mcp.json`, Windsurf는 MCP 설정의 원본 JSON 편집 화면을 연다. 다음 블록은 세 클라이언트가 지원하는 stdio 형식이다. 기존 설정에서는 `mcpServers` 아래에 `dallopay` 항목을 합친다. 설치 경로가 다르면 두 절대 경로를 함께 바꾼다.

```json
{
  "mcpServers": {
    "dallopay": {
      "command": "node",
      "args": ["C:\\DalloPay\\dallopay-mcp\\dist\\stdio.js"],
      "env": { "DALLOPAY_ENV_FILE": "C:\\DalloPay\\dallopay-mcp\\.env" }
    }
  }
}
```

재시작 후 `get_supported_chains_and_tokens`를 호출한다. 비어 있는 환경 파일로도 툴 검색이 가능하다. 나머지 기능에 필요한 값은 아래 표에 있다. GUI가 Node를 찾지 못하면 `command`에 `C:\\Program Files\\nodejs\\node.exe`를 지정한다.

### npm 공개 후 사용할 stdio 설정

macOS/Linux와 `npx`를 직접 실행할 수 있는 일반 MCP 클라이언트의 예시다. 경로를 실제 환경 파일로 바꾼다. Windows에서 npm 배포본을 실행할 때는 `command`를 `cmd.exe`, `args`를 `["/d","/c","npx","-y","dallopay-mcp@0.1.0"]`로 지정한다.

```json
{
  "mcpServers": {
    "dallopay": {
      "command": "npx",
      "args": ["-y", "dallopay-mcp@0.1.0"],
      "env": { "DALLOPAY_ENV_FILE": "/absolute/path/dallopay.env" }
    }
  }
}
```

### 배포 전 npm 패키지로 연결

소스 빌드 없이 제공된 TGZ를 사용할 수도 있다. Windows에서 파일을 다운로드한 디렉터리의 PowerShell에서 실행한다.

```powershell
npm install --prefix C:\DalloPay\installed .\dallopay-mcp-0.1.0.tgz
Copy-Item C:\DalloPay\installed\node_modules\dallopay-mcp\.env.example C:\DalloPay\installed\dallopay.env
```

위 stdio 설정의 `command`는 `node`, `args`의 파일 경로는 `C:\DalloPay\installed\node_modules\dallopay-mcp\dist\stdio.js`, 환경 파일은 `C:\DalloPay\installed\dallopay.env`로 지정한다. JSON 문자열에 넣을 때에는 역슬래시를 두 번 쓴다.

## 원격 클라이언트

공식 호스팅 서버를 사용할 때는 `https://dallopay-mcp-production.up.railway.app/mcp`를 등록한다. 별도로 배포한 서버에는 그 서버의 도메인과 키를 함께 사용한다. 인증 헤더는 `Authorization: Bearer <MCP_API_KEY>`다. 키 하나가 이 서버의 지갑·정책에 접근하므로 클라이언트는 같은 운영 주체의 신뢰된 에이전트로 제한한다.

Cursor의 Streamable HTTP 설정 예시다. 클라이언트 프로세스 환경에서 `MCP_API_KEY`를 읽는다. 다른 클라이언트에서는 해당 앱의 비밀값 입력 또는 헤더 설정을 사용한다.

```json
{
  "mcpServers": {
    "dallopay": {
      "url": "https://dallopay-mcp-production.up.railway.app/mcp",
      "headers": { "Authorization": "Bearer ${env:MCP_API_KEY}" }
    }
  }
}
```

OpenAI Responses API에는 아래 항목을 요청의 `tools` 배열에 넣는다. 호출하는 애플리케이션에서 `headers.Authorization`을 `"Bearer " + process.env.MCP_API_KEY`로 채운다. JSON 안의 자리표시자는 자동 치환되지 않는다. 첫 시험에는 조회 툴만 노출하며, 송금 권한이 필요한 에이전트에서만 `send_payment`를 목록에 추가한다.

```json
{
  "type": "mcp",
  "server_label": "dallopay",
  "server_url": "https://dallopay-mcp-production.up.railway.app/mcp",
  "headers": { "Authorization": "Bearer <SERVER_SIDE_MCP_API_KEY>" },
  "allowed_tools": ["get_supported_chains_and_tokens", "get_balance", "get_payment_receipt"],
  "require_approval": "always"
}
```

일반 SDK 클라이언트에서는 stdio 또는 `StreamableHTTPClientTransport(url, {requestInit:{headers:{Authorization: bearer}}})`를 사용한다. HTTP는 stateless JSON 응답을 사용한다. SDK가 요청에 `Accept: application/json, text/event-stream`을 설정한다. OAuth 자동 등록 전용 클라이언트에는 Bearer 헤더를 넣을 수 있는 어댑터가 필요하다.

## 지원 자산과 툴

| asset | 체인 | 토큰 계약 | 소수점 |
|---|---|---|---|
| `base:usdc` | Base 메인넷 8453 | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | 6 |
| `base-sepolia-tusdt` | Base Sepolia 84532 | `0xeabe91b8f305f4ebf01565d0c09350eaecb6df8a` | 6 |

| 툴 | 입력 | 결과 |
|---|---|---|
| `get_supported_chains_and_tokens` | `{}` | 각 자산의 체인·계약, RPC 설정, 송금·가맹점 설정 여부 |
| `get_balance` | `asset`, 선택적 `address` | 지정 지갑 또는 서버 지갑의 토큰 잔액과 최소 단위 금액 |
| `create_payment_link` | `asset`, `amount`, `external_reference` | 달로페이 가맹점 API가 발급한 `checkout_url` |
| `send_payment` | `asset`, `recipient`, `amount`, 선택적 `dry_run`, 실송금 시 `idempotency_key` | 시뮬레이션 결과 또는 서명된 거래 해시와 제출 상태 |
| `get_payment_receipt` | `asset`, `transaction_hash` | 발견 상태, 확정 여부, 블록, 해당 토큰의 송신·수신자와 이체액 |
| `get_x402_payment_terms` | `request_id`(달로페이 결제 요청 `/pay/` 뒤의 32자) | 달로페이 HTTP 402(x402) 응답의 조건: 네트워크(CAIP-2), 토큰, 최소 단위 금액, `pay_to`, `invoice_hash`. 부수 효과 없음 |
| `submit_x402_payment_proof` | `request_id`, `network`, `transaction`, `invoice_hash`, 선택적 `pay_to` | 지갑이 이미 보낸 거래의 해시를 달로페이에 알린다. 달로페이가 네트워크를 직접 읽어 `paid`(정산 영수증과 감사 항목) · `confirming` · `rejected`(이름 있는 코드)로 답한다. 서명·송금은 하지 않고, 달로페이에 결제 시도가 기록된다 |

금액은 `"1.25"`처럼 문자열로 보내며 최대 소수점 여섯 자리까지 받는다. 두 종류의 요청 키는 첫 글자가 영숫자이고 전체 길이 16~64자인 영숫자·하이픈·밑줄 문자열이다. 새 주문마다 UUID 하나를 생성해 보관하고, 재시도에는 같은 키를 쓴다.

시뮬레이션 요청 예시다. 수신 주소를 실제 허용 목록에 있는 주소로 교체한다.

```json
{
  "asset": "base-sepolia-tusdt",
  "recipient": "<ALLOWED_EVM_ADDRESS>",
  "amount": "1.25",
  "dry_run": true
}
```

`dry_run`을 생략해도 정책 검사와 실제 RPC `eth_call` 시뮬레이션까지만 실행한다. 송금하려면 서버가 실송금을 허용해야 하며 호출에 `dry_run: false`와 요청 키가 모두 있어야 한다. 네트워크 수수료는 서명 지갑의 ETH로 낸다. 이 서버의 지갑은 운영자가 지정한 EOA다. 달로페이 로그인 사용자의 CDP 스마트계정이나 외부 연결 지갑의 서명 권한을 상속하지 않는다.

## 환경변수

로컬에서는 MCP 클라이언트 환경에 `DALLOPAY_ENV_FILE`로 환경 파일의 절대 경로를 전달한다. 배포 환경에서는 서비스 변수를 직접 설정한다. API 키·서명키·RPC 주소를 에이전트 프롬프트나 프로젝트에 커밋하지 않는다.

| 변수 | 설정 |
|---|---|
| `BASE_RPC_URL`, `BASE_SEPOLIA_RPC_URL` | 사용할 체인의 HTTPS RPC. 로컬 테스트의 loopback HTTP도 허용한다. 매 작업에서 체인 ID를 확인하며 영수증에는 `finalized` 블록 지원이 필요하다. |
| `WALLET_ADDRESS` | 기본 잔액 조회와 서명 없는 시뮬레이션의 송신 주소. 서명키도 지정하면 두 주소가 일치해야 한다. |
| `PRIVATE_KEY` | 송금 전용 EVM 운영 지갑의 0x 형식 개인키. RPC 기반 읽기와 모의 실행은 지갑 주소만으로 가능하다. |
| `ENABLE_LIVE_SEND` | 기본값 `false`. 실제 브로드캐스트를 허용할 때만 `true`. 테스트넷 전용 운용 시 Base 메인넷 RPC는 비워 둔다. |
| `MAX_TX_AMOUNT_USD`, `DAILY_LIMIT_USD` | 1회·UTC 일일 송금 한도. 예시 파일은 각각 5, 20. 생략한 한도는 0이며 실송금 활성화에는 양수가 필요하다. |
| `ALLOWED_RECIPIENTS` | 쉼표로 구분한 허용 EVM 주소. 빈 목록은 모든 송금과 송금 시뮬레이션을 거절한다. |
| `LEDGER_PATH` | 영구 SQLite 파일 절대 경로. 기본값은 사용자 홈의 `.dallopay-mcp/ledger.sqlite`. 같은 지갑을 쓰는 stdio 인스턴스는 같은 파일을 사용한다. |
| `DALLOPAY_API_KEY`, `DALLOPAY_ORIGIN` | 가맹점 Secret API 키와 달로페이 API 오리진. 기본 오리진은 `https://dallopay.com`. |
| `MERCHANT_ASSET` | 가맹점 키에 해당하는 `base-sepolia-tusdt`(기본값) 또는 `base:usdc`. 라이브 키·자산 활성화 상태는 가맹점 설정을 따른다. |
| `CHECKOUT_SUCCESS_URL`, `CHECKOUT_CANCEL_URL` | 가맹점에서 허용한 성공·취소 복귀 URL. 에이전트가 요청별로 바꿀 수 없다. |
| `MCP_API_KEY` | 원격 접속 필수 Bearer 키. 공백 없이 32자 이상. `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`로 생성한다. 가맹점 키와 별도로 보관한다. |
| `MCP_ALLOWED_ORIGIN` | Origin 헤더를 보내는 클라이언트를 허용할 때 정확한 오리진 하나를 지정한다. 비어 있으면 Origin 없는 서버 간 호출만 받는다. |
| `HOST`, `PORT` | 로컬 HTTP 기본값은 `127.0.0.1`, `3000`. 컨테이너는 모든 인터페이스에서 수신하고 Railway가 제공한 포트를 사용한다. |
| `DALLOPAY_ENV_FILE` | 선택적 환경 파일. 프로세스 환경변수가 파일 값보다 우선한다. |

### 한도와 재시도

- 정책은 지원 스테이블코인 1개를 명목상 1 USD로 계산한다. 시세 변동·가스비는 한도에서 제외한다. 테스트넷 단위도 이 원장을 공유하면 같은 예산을 사용한다.
- 실송금 전에 SQLite 트랜잭션에서 일일 한도를 재검사하고, 요청·수신자·금액·nonce·서명된 거래 해시를 묶어 저장한다. 동시 요청과 프로세스 재시작에도 이 기록을 공유한다. 두 컴퓨터에서 같은 서명키로 별도 원장을 운영하면 원장 간 한도는 합산되지 않는다. 여러 장소에서 접속할 때는 하나의 HTTP 서버를 사용한다.
- 거절은 MCP `isError: true`와 JSON `code`, `message`로 반환한다. `RECIPIENT_DENIED`, `MAX_TX_AMOUNT_USD`, `DAILY_LIMIT_USD`, `IDEMPOTENCY_CONFLICT`를 구별할 수 있다.
- `submitted`는 RPC가 거래를 접수한 상태다. 응답이 유실되면 `broadcast_unknown`과 거래 해시를 돌려준다. 영수증을 먼저 조회하고, 재시도가 필요하면 같은 키를 쓴다. 미확실한 요청은 원래 서명된 바이트로만 다시 제출한다.
- 영수증 조회로 최종 블록을 확인할 때까지 예약 금액은 날짜가 바뀌어도 차감된다. 확정 성공은 블록의 UTC 날짜에 반영하고 확정 revert는 예약을 해제한다. `not_found`는 해당 RPC가 아직 거래를 관측하지 못했다는 뜻이다. 운영 클라이언트는 제출한 해시를 확정까지 조회해야 한다. 영구 미포함·교체 거래는 운영자가 nonce와 체인 기록을 대조해야 하며 자동으로 예약을 해제하지 않는다.
- `transfer_detected`는 지정한 토큰 계약의 Transfer 이벤트를 발견한 상태다. 에이전트가 보낸 거래는 `matches_sent_payment`로 송신자·수신자·금액 일치 여부까지 확인한다. 상점 주문 이행에는 해당 주문의 결제 상태도 대조한다. 원장은 전송할 수 있는 서명 바이트를 보유하므로 서비스 계정만 읽을 수 있는 경로에 둔다.

## Railway 배포

가맹점 API는 기존 달로페이 서버를 그대로 호출한다. MCP 프로세스는 Node의 SQLite와 영구 볼륨을 사용하는 단일 Railway 서비스로 구성했다.

1. 이 소스 디렉터리를 Railway 서비스의 루트로 지정한다. Railway는 동봉한 `Dockerfile`과 `railway.json`을 읽는다.
2. 서비스에 영구 볼륨을 추가해 **`/data`** 에 마운트하고 복제본을 1개로 둔다. 컨테이너 기본값은 `LEDGER_PATH=/data/ledger.sqlite`다. 실송금 모드에서 마운트가 없으면 시작을 중단한다.
3. Railway Variables에 위 표의 필요한 값을 설정한다. `MCP_API_KEY`를 반드시 지정하고, 최초 연결 시 `ENABLE_LIVE_SEND=false`를 유지한다. 볼륨 디렉터리의 소유권을 설정한 뒤 Node 프로세스는 `node` 사용자로 실행된다.
4. 연결된 저장소를 배포하거나, 프로젝트와 서비스를 선택한 Railway CLI에서 `railway up`을 실행한다. Public Networking에서 HTTPS 도메인을 생성한다. 공개 상태 확인은 `GET /healthz`, 인증된 MCP 요청은 `POST /mcp`다. 헬스체크에는 비밀값이나 RPC 상태가 포함되지 않는다.

로컬 컨테이너 실행 예시다. 환경 파일에 `MCP_API_KEY`를 먼저 설정한다.

```sh
docker build -t dallopay-mcp .
docker run --rm --env-file .env -e HOST=0.0.0.0 -e PORT=3000 -e LEDGER_PATH=/data/ledger.sqlite -p 127.0.0.1:3000:3000 -v dallopay-data:/data dallopay-mcp
```

## 검증과 npm 릴리스

```sh
npm ci
npm run typecheck
npm test
npm pack
npm publish --dry-run
```

`npm test`는 빌드 후 로컬 Anvil EVM과 최소 ERC-20 테스트 계약을 실행한다. 임시 키와 임시 SQLite 원장을 사용한다. 가맹점 요청은 로컬 HTTP 테스트 서버에서 검사한다. 검증 범위에는 두 전송 모드의 MCP 초기화, 다섯 툴, 실제 EVM 서명·채굴·영수증, 기본 dry run, 한도와 동시 요청, 재시도, 원격 인증이 포함된다. 테스트 바이너리는 Windows x64, Linux x64/arm64, macOS x64/arm64용 npm 선택 의존성으로 설치된다.

npm 계정에서 `dallopay-mcp` 이름을 게시할 권한을 확보하고 인증한 뒤 소스 디렉터리에서 `npm publish --access public`을 실행한다. 공개한 버전은 `npx -y dallopay-mcp@0.1.0`으로 실행한다. 공개 전에는 위의 소스 직접 실행 또는 제공한 npm 패키지 파일을 사용한다. `npx`에 다른 배포자의 동명 패키지가 선택되지 않도록 최초 공개 주체와 버전을 확인한다.

## 기존 코드와 연동 근거

| 출처 | 공용 모듈에 반영한 부분 |
|---|---|
| [Concordium MCP](https://github.com/Xx1132/dallopay-concordium-agent/blob/011d99d/src/mcp.js) | `src/server.ts`의 툴 등록 및 성공·오류 응답, stdio 검증 방식 |
| [HSK 고정소수점 처리](https://github.com/Xx1132/dallopay-hsk-agent/blob/5f82c3f/src/money.ts) | `src/money.ts`의 정수 단위 변환과 표시 함수 |
| [Agentic Markets 정책](https://github.com/Xx1132/dallopay-agentic-markets/blob/23a2d8e/src/market.mjs) · [정산 원장](https://github.com/Xx1132/dallopay-agentic-markets/blob/23a2d8e/src/hedera.mjs) | `src/policy.ts`의 1회·일일·예약액 검사, `src/ledger.ts`의 제출 전 영속 기록과 동일 거래 재사용 |
| [Celo 이체 증거](https://github.com/Xx1132/dallopay-celo-corridor-agent/blob/6695e2b/src/transferEvidence.ts) | `src/transfer-evidence.ts`의 정확한 Transfer 로그 대조 |
| [DalloPay 가맹점 클라이언트](https://dallopay.com/client.js) | `src/merchant.ts`의 `POST /v1/payment-intents`, Bearer, 최소단위 금액, 멱등성 키, `checkoutUrl` |
| [Solana Pay](https://github.com/Xx1132/dallopay-solana-pay/tree/3548317) | devnet 주문·reference 기반 검증 경로를 검토했다. 이 버전의 지원 자산은 위 EVM 표와 같다. |

요청한 패키지명 `@modelcontextprotocol/sdk`의 npm latest인 **1.32.2**를 고정했다. SDK v2는 별도 패키지명으로 배포되며 이 서버의 호환 범위는 v1 SDK가 협상하는 프로토콜 버전이다. [MCP SDK 서버 문서](https://ts.sdk.modelcontextprotocol.io/server) · [SDK 버전 안내](https://github.com/modelcontextprotocol/typescript-sdk) · [Railway 볼륨](https://docs.railway.com/volumes/reference) · [OpenAI 원격 MCP](https://developers.openai.com/api/docs/guides/tools-connectors-mcp)
