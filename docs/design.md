# 설계와 발견 사항 (v0.1 → v0.2)

기준점은 `main` `1487394ba8ff33d391d5c740f8f201f67ceb9aa9`(v0.1.0)입니다. 그 시점의 상태: npm 레지스트리에 `dallopay-mcp` 없음(`npm view` 404, 2026-12-05 재확인), Railway 서비스는 저장소의 `Dockerfile`·`railway.json`으로 배포되는 v0.1(운영 도메인에는 능동 시험을 하지 않았습니다), CI 없음.

## 결정 요약

| 결정 | 이유 |
|---|---|
| 로컬 stdio와 단일 운영자 HTTP는 그대로 둔다 | 기존 사용자의 설정과 다섯 툴의 이름·입력을 깨지 않기 위해. 이 두 모드에는 계정이 하나(운영자)뿐이다. |
| 여러 계정은 `PUBLIC_URL`로 켜는 별도 모드다 | 운영자 키 하나로 모든 사람을 받는 구조(v0.1)를 고치는 대신, 토큰마다 계정을 정하는 리소스 서버를 새로 둔다. 두 모드가 같은 원장 형식과 엔진을 쓴다. |
| 이 서버는 OAuth 리소스 서버이고 인증 서버가 아니다 | 로그인·동의·클라이언트 등록·토큰 해지는 계정을 가진 쪽(달로페이)의 일이다. 토큰은 RFC 7662 introspection으로 매 요청 확인한다: 캐시가 없어 해지가 다음 호출부터 적용된다. |
| 계정 = (발급자, `sub`)의 해시 | 이메일·이름을 원장에 두지 않는다. 같은 사람이 다른 발급자에서 오면 다른 계정이다. |
| 권한은 네 개: `balance:read`, `payments:simulate`, `payments:send`, `invoices:create` | 읽기, 미리보기, 실제 송금, 청구서를 나눠서 미리보기만 주는 연결을 만들 수 있게. 관리(`account:manage`)는 `/account`라는 다른 리소스의 권한이라 `/mcp` 토큰이나 에이전트로는 얻을 수 없다. |
| 에이전트 자격증명은 이 서버가 발급한다(`dpa_` + 32바이트) | 소유자가 화면(CLI)에서 지갑·권한·한도·만료를 보고 만든다. 해시만 저장하고 인증 서버로 보내지 않는다. 해지·일시정지가 다음 호출에 적용된다. |
| 지갑 종류를 넷으로 나눈다 | `watch`(읽기), `external`(서명으로 증명한 내 지갑, 결제마다 그 지갑이 서명), `managed`(서버가 계정별로 봉인한 테스트넷 키, 위임 에이전트용), `operator`(v0.1의 환경 변수 지갑). 주소만으로 서명 권한을 추정하지 않는다. 달로페이 웹의 내장 지갑(CDP 스마트 계정)은 이 서버가 서명할 수 없어 `watch`로만 등록된다. |
| 사람의 승인은 신뢰 화면 + 지갑 서명이다 | 모델의 답, 도구 인자, 클라이언트의 확인 창은 승인이 아니다. 승인 화면은 이 서버가 그리고(CSP `default-src 'none'`), 서명은 EIP-712 `PaymentApproval`(계정·지갑·체인·토큰·정수 금액·받는 주소·만료·요청 ID)이거나, external 지갑이 직접 보낸 거래다. |
| 예산과 nonce를 서명 전에 잡는다 | v0.1은 서명한 뒤 예약했다. 지금은 한 트랜잭션에서 예산 확인과 nonce 할당을 하고, 그 nonce로 서명하고, 서명된 바이트를 저장한 뒤 전송한다. |
| 시간만으로 예약을 풀지 않는다 | 응답을 잃은 결제는 체인의 사실(영수증, 확정된 nonce)로만 정리한다. 대조 작업(reconciler)이 클라이언트 없이 돈다. |
| `dist/`를 커밋하고 git 설치 때 빌드하지 않는다 | `npx github:…#커밋`이 Windows에서 시작되게(아래 발견 F9). |

## 발견 → 영향 → 고침 → 회귀 테스트

| # | 파일·함수 (v0.1) | 영향받는 사용자 | 고침 (v0.2) | 회귀 테스트 |
|---|---|---|---|---|
| F1 | `src/http-app.ts` `httpApp`: Bearer `MCP_API_KEY` 하나, 모든 요청이 같은 `Payments`(지갑 하나·가맹점 키 하나) | 호스팅 서버의 모든 사용자. 키를 받은 사람은 누구나 운영자 지갑과 가맹점 키를 운영자 한도까지 쓴다. 세션 ID나 `user_id` 인자로는 누구인지 증명할 수 없다. | 호스팅 모드: 요청마다 토큰을 introspection하고 `Principal`(계정·권한·에이전트·지갑)을 만들어 그 요청 전용 MCP 서버를 연다. 옛 키는 `LEGACY_MCP_API_KEY`로만, `/mcp/legacy`에서 운영자 계정에만 닿는다. 공개 안내에서 공유 키를 뺐다. | hosted 14·15·16·20·27, smoke-pack "hosted HTTP process" |
| F2 | `src/ledger.ts` `sends.id`(멱등성 키)가 전역 기본 키 | 두 계정이 같은 키를 쓰면 뒤 계정이 앞 계정의 결과(해시·금액)를 받거나 거절된다. | `payment_sends` `UNIQUE(tenant, idem)`, 결제 요청·가맹점 링크도 `(tenant, 참조)` | hosted 20·26 |
| F3 | `src/ledger.ts` 하루 사용량 질의 `FROM sends WHERE …`: 계정·지갑 구분 없음 | 여러 계정이 하나의 하루 한도를 나눠 쓰고, 서로의 사용량에 막힌다. | 지갑별 사용량(`usage("wallet")`) + 에이전트별 하위 한도(`usage("agent")`), UTC 날짜, 미정 예약 포함 | hosted 21, ledger 31·32·33 |
| F4 | `src/engine.ts` `send`: `chain.sign()`(RPC의 pending nonce) 뒤에 `ledger.reserve()` | 동시 요청이 같은 nonce로 서명하고 두 번째는 원장 제약에 걸려 실패, 서명된 거래는 기록되지 않은 채 메모리에 남는다. 예산 검사가 서명 뒤라 거절될 서명이 만들어진다. 외부 지갑·브라우저 서명자는 지원하지 않았다. | `reserve()`가 `BEGIN IMMEDIATE` 안에서 예산 확인과 nonce 할당(max(RPC pending, 원장 최대+1))을 함께 하고, 그 nonce로 서명 → `signed()`로 바이트 저장 → 전송. 로컬 서명 실패만 예약을 버린다. 재시도는 저장된 바이트를 다시 보낸다. external 지갑은 사용자의 지갑이 보내고 서버는 calldata를 대조해 `submitted_external`로 기록한다. | engine 8·9, hosted 21·23·24, ledger 32 |
| F5 | `src/engine.ts` `receipt`: 해시만 알면 원장 항목을 찾아 정산하고 일치 여부를 돌려줌 | 여러 계정이면 다른 계정의 결제 여부·멱등성 키가 드러나고 그 정산을 건드린다. | 공개 체인 정보(상태·Transfer·확정)는 누구에게나, `matches_sent_payment`·`payment`와 정산은 그 결제를 보낸 계정에만 | hosted 20·23 |
| F6 | `src/merchant.ts`: 환경 변수의 가맹점 키 하나 | 모든 연결이 운영자 가맹점으로 결제 링크를 만든다. | 계정별 가맹점 키(`PUT /account/merchant`, AES-256-GCM, AAD `merchant:<계정>`), 계정별 참조 멱등성, 로컬 중복 확인 후 호출. 오류는 HTTP 상태와 코드 모양의 값만 전한다. | hosted 26·28 |
| F7 | `src/engine.ts` dry run 결과: 송신·수신·금액·상태뿐 | 미리보기를 보고도 어느 네트워크·토큰 계약·지갑·수수료인지 모른다. | 네트워크, 체인 ID, 테스트넷 여부, 토큰 계약, 정수 금액, 보내는 지갑, 예상 수수료(또는 이유), 승인 필요 여부, 정책 버전, 남은 하루 한도(에이전트는 둘 중 낮은 값) | hosted 18·21 |
| F8 | 승인 개념 없음(운영자 키가 한도 안에서 무엇이든 서명) | 사람이 결제마다 확인할 방법이 없다. | 결제 요청(`awaiting_approval`) + 신뢰 화면 + 서명. 승인 시점에 만료·지갑·에이전트 해지·현재 정책·예산을 다시 확인 | hosted 19·24·25 |
| F9 | `package.json` `build`·`prepack` 스크립트 + devDependency `@foundry-rs/anvil` | `npx github:Xx1132/dallopay-mcp#…`가 Windows에서 시작되지 않는다: npm이 git 의존성을 준비하려고 devDependencies까지 설치하고, anvil의 postinstall(`TARGET_TOOL=anvil node …`)이 cmd.exe에서 실패한다. v0.1의 README가 안내한 바로 그 명령이다. | 빌드 스크립트 이름을 `compile`로, `prepack` 삭제, `prepublishOnly`로 공개 전 빌드. `dist/`는 커밋되고 CI가 소스와 대조한다. | `scripts/smoke-npx.mjs`(푸시된 커밋으로 실행, 빈 캐시) |
| F10 | `src/http-app.ts`: `GET /mcp`가 SSE를 열려 함 | 상태 없는 서버에서 의미 없는 스트림. | `GET`/`DELETE` → 405 | hosted 14 |
| F11 | 단일 SQLite 파일, 여러 프로세스 | 같은 원장을 두 프로세스가 쓰면? | WAL + `busy_timeout` + `BEGIN IMMEDIATE`로 여러 프로세스가 같은 예산·nonce를 지킨다(시험함). 여러 컴퓨터(복제본)는 지원하지 않는다: 아래 "단일 복제본". | ledger 32 |

## 주체와 권한

```
요청 ─▶ Host 확인(421) ─▶ IP 속도 제한 ─▶ Origin 확인(403) ─▶ 토큰
         ├ dpa_…            → 원장에서 해시로 찾음 (인증 서버에 보내지 않음) → agent
         ├ LEGACY 키        → /mcp/legacy에서만 operator
         └ 그 밖            → introspection: active, iss == AUTH_ISSUER, exp, aud ∋ <서버>/mcp → user
       ─▶ 계정 속도 제한·동시 실행 제한 ─▶ 권한이 있는 툴만 등록한 MCP 서버(요청마다 새로)
       ─▶ 툴 호출마다 권한 재확인 + 인자에 든 지갑·요청·결제의 소유 확인
```

`user`(OAuth로 로그인한 사람)는 실제 송금이 항상 승인 요청이 된다. `agent`는 소유자가 `delegated_sends`를 켠 경우에만, `managed` 테스트넷 지갑에서, 지갑 한도와 자기 한도 안에서 바로 보낸다. 그 밖의 에이전트는 승인 요청을 만들 뿐이다.

## 결제 상태 기계

```
                     (dry run: 아무것도 기록하지 않음)
send_payment(live) ─┬─▶ awaiting_approval ──승인 서명──▶ approved ─┐
                    │        │ 만료           │ 정책·예산 재확인 실패    │
                    │        ▼                ▼                       │
                    │     expired          failed                     │
                    └─▶ (위임·운영자) ─────────────────────────────────┤
                                                                      ▼
                         reserved ──서명──▶ signed ──전송──▶ submitted ──영수증(확정)──▶ finalized
                         (예산+nonce)        (바이트 저장)  │  └ 응답 유실 → broadcast_unknown(같은 바이트 재전송)
                            │                              │              └▶ reverted(예약 해제)
                            └ 로컬 서명 실패 → 버림          └ 확정 nonce가 지나갔는데 영수증 없음 → needs_review
external 지갑: awaiting_approval ──지갑이 보냄, calldata 대조──▶ submitted_external ──▶ finalized / reverted
```

- 열린 상태(`reserved`, `signed`, `submitted`, `submitted_external`, `needs_review`)는 날짜가 바뀌어도 예산에 남는다.
- 같은 멱등성 키의 재시도는 새 서명을 만들지 않는다: `signed` 이후에는 저장된 바이트를 다시 보낸다.
- `broadcast_unknown`은 "모름"이다. 대조 작업이 영수증을 찾거나, 서명자의 확정 nonce가 그 결제의 nonce를 넘었는데 영수증이 없으면 `needs_review`로 둔다(사람이 본다).
- 영수증은 토큰 계약의 `Transfer`에서 from·to·금액이 결제와 같은지, 블록이 `finalized` 이하이고 그 높이의 정규 블록인지(재편 확인)를 본다. 다른 거래·다른 토큰의 Transfer는 일치로 세지 않는다.

## 원장과 마이그레이션

SQLite(`node:sqlite`, WAL). 표: `tenants`, `wallets`(계정별 주소 유일, 정책과 `policy_version`), `agents`(토큰 해시), `payment_sends`(`UNIQUE(tenant,idem)`, `UNIQUE(chain,signer,nonce)`), `send_attempts`, `payment_requests`, `link_challenges`, `merchants`(봉인된 키), `merchant_links`, `audit`.

v0.1 원장(`sends` 표)을 열면 자동으로:

1. `VACUUM INTO <원장>.v1-backup-<시각>`으로 백업을 만든다.
2. 설정된 운영자 지갑이 서명한 행은 `operator` 계정의 `operator` 지갑으로 옮긴다. 서명 바이트가 있는 `reserved` 행은 `signed`로(재시작 뒤 같은 바이트로 재전송).
3. 누구 것인지 알 수 없는 행(다른 서명자, 운영자 지갑 미설정)은 `quarantine:v1` 계정으로 격리한다: 어떤 연결에도 보이지 않고 예산에도 섞이지 않는다.
4. 옛 표는 `sends_v1`로 이름을 바꾸고 그 안의 서명 바이트를 지운다.

롤백은 백업 파일을 원장 자리에 되돌리고 v0.1을 다시 배포하는 것이다([operations.md](operations.md#롤백)). ledger 29·30 테스트가 이 순서와 복원을 시험한다.

## 단일 복제본

원장은 한 컴퓨터의 SQLite 파일이다. 같은 볼륨을 쓰는 여러 프로세스는 안전하지만(시험함), 복제본을 둘 이상 띄우면 각자 다른 원장을 가져 하루 한도와 nonce가 나뉜다. Railway에서는 복제본 1, `/data` 볼륨이 필수이고, 호스팅 모드는 볼륨이 없으면 시작하지 않는다(`container-entry.sh`). 여러 복제본이 필요하면 원장을 Postgres 같은 공유 저장소로 옮기는 별도 작업이다.

## 막힌 의존성 (외부 권한 대기)

운영 서버를 호스팅 모드로 바꾸려면 달로페이 인증 서버 쪽 변경이 필요합니다. 이 작업 범위에서는 바꾸지 않았습니다(운영 OAuth 등록 변경은 사용자 승인 사항).

- **리소스 등록**: 달로페이 인증 서버의 리소스 목록은 `https://dallopay.com/mcp`와 `/api/v1`로 고정되어 있다(`packages/parcelpay/integrations/oauth.mjs`, 읽기만 함). Railway 서버의 `<서버>/mcp`·`<서버>/account`를 더하거나, 이 서버를 `dallopay.com` 아래 경로로 둬야 한다.
- **introspection**: 그 인증 서버에는 RFC 7662 엔드포인트와 리소스 서버용 클라이언트 자격증명이 없다. 더하거나, 같은 효과의 검증(서명된 JWT + 해지 목록)을 정해야 한다.
- **클라이언트 등록**: 등록된 앱만 받는다(지금은 달로페이 Android 앱 하나). Claude(`https://claude.ai/api/mcp/auth_callback`), Cursor(`http://localhost:8787/callback`, 문서 기준), 관리 CLI(`http://127.0.0.1:33418/callback`)를 등록하거나, CIMD(클라이언트 ID 메타데이터 문서)나 동적 등록을 지원해야 한다.

그 전까지 호스팅 모드는 테스트 인증 서버(`test/support/dev-as.mjs`, `npm run staging`)로만 끝까지 시험했습니다.

## 사양·SDK 버전과 출처

- MCP 사양 2026-07-28(최신): [Authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization), [Transports](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports), [Security best practices](https://modelcontextprotocol.io/specification/2026-07-28/basic/security_best_practices). 상태 없는 Streamable HTTP(세션 없음, GET/DELETE 405), PRM(RFC 9728) 경로 우선 탐색, PKCE S256, RFC 8707 `resource`, 대상(audience) 확인, 토큰 전달 금지, `insufficient_scope` 단계 상승, Origin 확인을 따른다.
- TypeScript SDK `@modelcontextprotocol/sdk` **1.32.2**(v1 유지 계열). v1이 협상하는 프로토콜 버전은 2025-11-25까지다. v2는 `@modelcontextprotocol/server`·`client`로 나뉜 별도 패키지라 이번에는 옮기지 않았다(남은 위험 R6).
- OAuth: RFC 6749·7636(PKCE)·8414(AS 메타데이터)·8707(리소스 지시자)·9728(PRM)·7662(introspection)·7009(해지)·9207(`iss` 응답 파라미터), OAuth 2.1 초안.
- EIP-712(승인 서명), EIP-191(지갑 연결 메시지).
- 클라이언트 문서: Claude [Custom connectors](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp), Cursor [MCP](https://docs.cursor.com/context/model-context-protocol)(2026-12 기준 docs.grok.com으로 이동), Windsurf [MCP](https://docs.windsurf.com/windsurf/cascade/mcp)(docs.devin.ai로 이동), OpenAI [Remote MCP](https://platform.openai.com/docs/guides/tools-remote-mcp).

## v0.1에서 가져온 코드의 출처

| 출처 | 반영한 곳 |
|---|---|
| [Concordium MCP](https://github.com/Xx1132/dallopay-concordium-agent/blob/011d99d/src/mcp.js) | `src/server.ts`의 툴 등록과 응답 형식 |
| [HSK 고정소수점](https://github.com/Xx1132/dallopay-hsk-agent/blob/5f82c3f/src/money.ts) | `src/money.ts` |
| [Agentic Markets 정책·원장](https://github.com/Xx1132/dallopay-agentic-markets/blob/23a2d8e/src/market.mjs) | `src/policy.ts`, `src/ledger.ts`의 예약 검사 |
| [Celo 이체 증거](https://github.com/Xx1132/dallopay-celo-corridor-agent/blob/6695e2b/src/transferEvidence.ts) | `src/transfer-evidence.ts` |
| DalloPay `POST /v1/payment-intents` | `src/merchant.ts` |

## 테스트 번호

위 표의 번호는 아래 테스트입니다(`node --test`의 이름 그대로).

| 번호 | 파일 | 테스트 |
|---|---|---|
| 1 | account-cli | account owner CLI |
| 2 | account-cli | browser sign-in: PKCE S256, account resource, state, then the account |
| 3 | account-cli | a reply with another state is refused |
| 4 | account-cli | owner commands: wallet, policy, agent, revoke, stop sends |
| 5 | account-cli | secrets never come from arguments; plain http only for loopback |
| 6 | engine | policy rejects per-tx, unlisted recipients, excess precision and absent live keys before signing |
| 7 | engine | exact limit passes; dry runs consume nothing and daily overage also blocks simulation |
| 8 | engine | competing writers on the same SQLite ledger cannot overspend |
| 9 | engine | unknown broadcast, restart and retry preserve the signed hash and reserve funds |
| 10 | engine | disabled signing and missing remote credential fail closed |
| 11 | engine | new UTC days retain unresolved reservations and release finalized prior-day spends or reverts |
| 12 | engine | wrong chain and failed simulation cannot enter signing or submission |
| 13 | hosted | hosted multi-account service |
| 14 | hosted | discovery: 401 names the metadata and scope; metadata names the issuer |
| 15 | hosted | SDK client completes OAuth: PRM, AS metadata, PKCE S256, resource, token |
| 16 | hosted | tokens: wrong audience, expired, revoked, unknown agent credential |
| 17 | hosted | owners connect wallets and set limits on /account |
| 18 | hosted | A reads and simulates without side effects |
| 19 | hosted | A's live send waits for A's approver; only the exact terms sign it |
| 20 | hosted | B cannot read or change A's requests, payments, wallets or agents |
| 21 | hosted | delegated agents share the wallet's daily limit; nonces stay unique |
| 22 | hosted | revoking or pausing an agent applies to its next call |
| 23 | hosted | lost RPC reply and restart never pay twice; the reconciler settles without a client |
| 24 | hosted | external wallet: the wallet sends; only the exact transfer is recorded |
| 25 | hosted | approval requests expire and re-check the current policy |
| 26 | hosted | merchant links use each account's own credential and reference scope |
| 27 | hosted | legacy key reaches only the operator account, only on /mcp/legacy |
| 28 | hosted | activity is per account; logs carry no secrets |
| 29 | ledger | v1 ledger migrates to tenants with a restorable backup; foreign rows are quarantined |
| 30 | ledger | without a configured operator every v1 row is quarantined |
| 31 | ledger | UTC midnight: finalized spend resets, open reservations carry over |
| 32 | ledger | separate processes on one ledger keep one daily budget and unique nonces |
| 33 | ledger | an agent's daily limit applies inside the wallet's; managed keys open only for their account |
| 34 | ledger | amounts: six decimals, 12 integer digits, exact sums beyond 2^53 |
| 35 | ledger | log redaction masks tokens, keys, signed bytes and URL paths |

그 밖에 `test/evm.test.mjs`의 6개(로컬 EVM에서 실제 서명·채굴·영수증, v0.1부터 있던 것)가 함께 돕니다. 합계 41개.
