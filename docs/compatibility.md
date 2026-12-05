# 클라이언트 호환성

근거의 뜻: **실행** = 이 저장소의 자동 시험이나 스크립트가 그 방식으로 실제로 연결해 호출함. **문서 확인** = 그 클라이언트의 공식 문서로 설정 형식만 확인함(앱을 띄워 보지 않음). **미실행** = 해 보지 않음. SDK 시험은 데스크톱 앱 실행으로 세지 않습니다. 2026-12-05 기준.

| 클라이언트 | 전송 | 인증 | 연결 | 툴 목록 | 첫 읽기 | dry run | 쓰기 승인 | 근거 |
|---|---|---|---|---|---|---|---|---|
| TypeScript SDK 1.32.2 `StdioClientTransport` | stdio | 없음(로컬) | `node dist/stdio.js`, `cmd.exe /d /c npx -y github:…#커밋` | 5개 | `get_supported_chains_and_tokens` | 지갑 없을 때 `NO_WALLET` | 환경 파일 한도 | **실행**: smoke-pack, smoke-npx(Windows, 빈 캐시), engine/evm 테스트 |
| TypeScript SDK 1.32.2 `StreamableHTTPClientTransport` + `authProvider` | Streamable HTTP | OAuth 2.1 PKCE S256, `resource` | 401 → PRM → AS 메타데이터 → 인가 → 토큰 | 권한에 맞게 6–7개 | `get_account`, `get_balance` | `simulated` + 수수료 | `awaiting_approval` → 승인 화면 서명 | **실행**: hosted 15·18·19 (시험용 인증 서버) |
| TypeScript SDK + `Authorization: Bearer dpa_…` | Streamable HTTP | 에이전트 자격증명 | 헤더 | 권한에 맞게 | `get_account` | ✓ | 위임 한도 안에서 `submitted` / 위임 없으면 승인 요청 | **실행**: hosted 21·22·23 |
| TypeScript SDK + 옛 키 | Streamable HTTP | Bearer(`LEGACY_MCP_API_KEY`) | `/mcp/legacy` | 5개 | ✓ | ✓ | 운영자 한도 | **실행**: hosted 27, smoke-pack |
| curl / 원시 JSON-RPC | Streamable HTTP | Bearer | `POST /mcp`, `Accept: application/json, text/event-stream` | ✓ | ✓ | ✓ | ✓ | **실행**: 로컬 스테이징에서 문서 예시를 받음 |
| `dallopay-mcp-account` (관리 CLI) | HTTPS `/account` | OAuth PKCE S256, `state`, 루프백 | 브라우저 로그인 | — | `show` | — | 에이전트 발급·해지, `sends-pause` | **실행**: account-cli 테스트(별도 프로세스), smoke-npx(`--help`) |
| Claude Desktop (Windows) | stdio | 없음 | `claude_desktop_config.json`의 `command`/`args`/`env` | — | — | — | — | **문서 확인**. 같은 `cmd.exe /d /c npx …` 명령은 SDK로 실행함 |
| Claude Desktop·claude.ai 사용자 지정 커넥터 | Streamable HTTP | OAuth(리다이렉트 `https://claude.ai/api/mcp/auth_callback`) | 설정 › 커넥터 › URL | — | — | — | — | **문서 확인**, 미실행: 인증 서버에 Claude 클라이언트 등록이 필요(외부 권한 대기) |
| Cursor | stdio / Streamable HTTP | 없음 / OAuth(PRM + 동적 등록 또는 정적 `auth`, 리다이렉트 `http://localhost:8787/callback`) / `headers`의 `${env:NAME}` | `mcp.json` | — | — | — | — | **문서 확인**(Cursor 문서는 2026-12에 docs.grok.com으로 이동) |
| Windsurf (Devin Desktop) | stdio / HTTP | 없음 / OAuth(동적 등록 기본, `oauthClientId`) / `headers` | `mcp_config.json` | — | — | — | — | **문서 확인**(docs.devin.ai) |
| OpenAI Responses API `tools: [{type:"mcp"}]` | Streamable HTTP(공개 URL 필요) | `headers.Authorization`(에이전트 자격증명) | `server_url` | `allowed_tools`로 좁힘 | — | — | — | **문서 확인**, 미실행: 공개 서버와 API 키가 필요 |
| Python SDK `streamablehttp_client` | Streamable HTTP | `headers` 또는 `auth` | — | — | — | — | — | **미실행** |
| MCP Inspector | stdio / HTTP | — | — | — | — | — | — | **미실행** |

## Windows에서 주의할 것

- GUI 앱은 `npx.cmd`를 바로 실행하지 못할 때가 있어 `"command": "cmd.exe", "args": ["/d","/c","npx",…]`를 씁니다. 노드를 못 찾으면 `"command": "C:\\Program Files\\nodejs\\node.exe"`와 설치된 `dist\\stdio.js` 경로를 씁니다.
- JSON 안의 경로는 역슬래시를 두 번 씁니다.
- 개발용 `npm ci`는 `--ignore-scripts`가 필요합니다(`@foundry-rs/anvil`의 postinstall이 POSIX 문법). GitHub 고정 설치(`npx github:…`)는 이 문제와 상관없습니다(v0.2에서 고침, design.md F9).
- 관리 CLI는 브라우저를 `rundll32 url.dll,FileProtocolHandler`로 엽니다(셸을 거치지 않아 URL의 `&`가 깨지지 않음). 안 열리면 출력된 URL을 직접 엽니다(`--no-browser`).

## MCP 서버 연결 vs LLM API에 MCP 클라이언트 붙이기

- **앱이 연결**(Claude Desktop, Cursor, Windsurf): 사람이 앱 안에서 로그인 창과 승인 화면을 봅니다. OAuth 연결이 맞습니다.
- **API가 연결**(OpenAI Responses의 원격 MCP, 내 백엔드의 SDK): 요청을 보내는 서버가 자격증명을 헤더에 넣습니다. 사람이 없으므로 에이전트 자격증명(권한·한도·만료)을 쓰고, `allowed_tools`로 필요한 툴만 엽니다. API 쪽의 `require_approval`은 그 API 사용자 화면의 확인일 뿐 결제 승인이 아닙니다.
