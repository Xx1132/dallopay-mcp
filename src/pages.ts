// Trusted screens served by the MCP server itself. The agent never renders
// them and cannot change their terms: every value comes from the ledger row.
const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
const json = (v: unknown) =>
  JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");

export const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function page(title: string, rows: [string, string][], data: unknown, note: string, action: string) {
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${esc(title)}</title><link rel="stylesheet" href="/assets/wallet.css"></head>
<body><main><h1>${esc(title)}</h1>
<dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>
<p class="note">${esc(note)}</p>
<button id="go" type="button">${esc(action)}</button><p id="status" role="status"></p></main>
<script type="application/json" id="dallo-data">${json(data)}</script>
<script src="/assets/wallet.js"></script></body></html>`;
}

export function approvalPage(s: any) {
  const r = s.request;
  const rows: [string, string][] = [
    ["상태 / Status", r.status],
    ["네트워크 / Network", `${s.network} (chain ${s.chain_id})`],
    ["토큰 / Token", `${s.token} ${s.token_contract}`],
    ["보내는 지갑 / From", r.sender],
    ["받는 주소 / To", r.recipient],
    ["금액 / Amount", `${r.amount} ${s.token}`],
    ["만료 / Expires", r.expires_at],
    ["요청 / Request", r.request_id],
  ];
  const send = s.approve_with === "sender_wallet_transaction";
  return page(
    "DalloPay 송금 승인 / Payment approval",
    rows,
    {
      mode: r.status !== "awaiting_approval" ? "done" : send ? "send" : "sign",
      typed: s.typed_data,
      tx: s.transaction,
    },
    send
      ? "지갑 창에 표시되는 받는 주소·금액·토큰이 위와 같을 때만 보내세요. 이 지갑에서 직접 보내는 거래라 서버 한도는 이 화면을 연 요청에만 적용됩니다. / Send only if your wallet shows the same recipient, amount and token. Your wallet submits this itself; the server's limits cover only this approval screen."
      : "승인 지갑으로 위 조건에 서명합니다. 서명 창의 to·amount·token·chainId가 위와 같을 때만 서명하세요. / Sign these exact terms with your approver wallet only if the signature window shows the same to, amount, token and chainId.",
    send ? "지갑에서 보내기 / Send from wallet" : "승인 지갑으로 서명 / Sign with approver wallet",
  );
}
export function linkPage(c: { address: string; message: string; approver: boolean; used: boolean; expiresAt: number }) {
  return page(
    "DalloPay 지갑 연결 / Connect wallet",
    [
      ["지갑 / Wallet", c.address],
      ["역할 / Role", c.approver ? "승인 지갑 / approver" : "보내는 지갑 / sender"],
      ["만료 / Expires", new Date(c.expiresAt).toISOString()],
    ],
    { mode: c.used ? "done" : "link", address: c.address, message: c.message },
    "이 서명은 돈을 보내지 않습니다. 지갑 소유를 확인할 뿐입니다. / This signature moves no funds; it proves you control the wallet.",
    "지갑으로 서명 / Sign with wallet",
  );
}

export const WALLET_CSS = `body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#0b1830;color:#f4f1e8}
main{max-width:560px;margin:40px auto;padding:24px}h1{font-size:22px}dl{display:grid;grid-template-columns:max-content 1fr;gap:8px 16px}
dt{color:#94a3b8}dd{margin:0;word-break:break-all;font-family:ui-monospace,monospace}.note{color:#cbd5e1}
button{font:inherit;padding:12px 20px;border-radius:10px;border:0;background:#f4f1e8;color:#0b1830;cursor:pointer}
button:disabled{opacity:.5}#status{min-height:1.5em}`;

export const WALLET_JS = `(()=>{const d=JSON.parse(document.getElementById("dallo-data").textContent);
const btn=document.getElementById("go"),st=document.getElementById("status");
const say=t=>{st.textContent=t};if(d.mode==="done"){btn.hidden=true;say("이미 처리된 요청입니다. / Already handled.");return}
const hex=s=>"0x"+Array.from(new TextEncoder().encode(s),b=>b.toString(16).padStart(2,"0")).join("");
async function post(path,body){const r=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.message||j.code||("HTTP "+r.status));return j}
btn.addEventListener("click",async()=>{btn.disabled=true;try{const eth=window.ethereum;if(!eth)throw new Error("브라우저 지갑이 없습니다. / No browser wallet found.");
const [acct]=await eth.request({method:"eth_requestAccounts"});const base=location.pathname;
if(d.mode==="link"){if(acct.toLowerCase()!==d.address.toLowerCase())throw new Error("지갑에서 "+d.address+" 계정을 고르세요. / Select "+d.address+".");
const sig=await eth.request({method:"personal_sign",params:[hex(d.message),acct]});await post(base,{signature:sig});say("연결했습니다. / Connected.")}
else if(d.mode==="sign"){const t=d.typed;const typed={...t,types:{EIP712Domain:[{name:"name",type:"string"},{name:"version",type:"string"}],...t.types}};
const sig=await eth.request({method:"eth_signTypedData_v4",params:[acct,JSON.stringify(typed)]});const r=await post(base+"/approve",{signature:sig});
say("승인했습니다: "+(r.payment_status||r.status)+" / Approved.")}
else if(d.mode==="send"){const tx=d.tx;if(acct.toLowerCase()!==tx.from.toLowerCase())throw new Error("지갑에서 "+tx.from+" 계정을 고르세요. / Select "+tx.from+".");
await eth.request({method:"wallet_switchEthereumChain",params:[{chainId:tx.chainId}]});
const hash=await eth.request({method:"eth_sendTransaction",params:[{from:tx.from,to:tx.to,data:tx.data,value:tx.value}]});
for(let i=0;;i++){try{await post(base+"/submitted",{transaction_hash:hash});break}catch(e){if(i>=9||!/visible/i.test(e.message))throw e;await new Promise(r=>setTimeout(r,3000))}}
say("보냈습니다: "+hash+" / Sent.")}btn.hidden=true}catch(e){say(String(e&&e.message||e));btn.disabled=false}})})();`;
