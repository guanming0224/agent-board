# 中控台不呼叫 LLM：程式碼審查

對應 DISPATCH §1.3-2「中控台本身不呼叫任何 LLM」與 §10 驗收項「中控台本身沒有任何 LLM 呼叫（程式碼審查確認）」。

- **日期：** 2026-11-03
- **審查的版本：** `97f4425`（main）加上本次新增的檢查腳本
- **結論：** 通過。hub、daemon、hook、web 與隨發布檔散布的第三方套件都沒有呼叫任何 LLM 服務。
  唯一用到 Claude 的方式是 daemon 在 PTY 裡開使用者自己登入的 `claude` CLI（互動模式），
  送進去的字只有六種來源：使用者在網頁打的、使用者建立 session 時填的第一個指令、
  使用者按「請隊長拆解」或「/clear」送出的固定文字、使用者自己設定並啟用的交接規則、
  使用者打開的「任務自動執行」送的固定格式任務提示（2026-11-06 補）、
  使用者打開的「額度恢復後自動接續」送的固定一行（2026-11-06 補）、
  session 裡的 Claude 自己呼叫派工工具（MCP，設定「允許 session 派工」開著時）送給成員的工作與送回的結果（2026-11-06 補）、
  使用者按「帶入進度卡」送出的卡片內容一行、按「請隊長更新 ◈」送出的固定一行（2026-11-08 P3 項目一補）。
  進度卡的 MCP 工具（get_progress／update_progress）只讀寫 hub 的資料，不送任何字進 PTY。
  隊長自主擴編（2026-11-10）：守則只寫在 MCP 工具說明與工具回傳裡（Claude 呼叫才看到），不用 hook 注入、不自動送字；
  團隊模式（2026-11-21，CONTRACTS §27）：使用者在新增 session 勾「團隊模式」時，daemon 啟動 agent 時把一段**寫死在
  `protocol/src/leadGuide.ts` 的固定英文**（`teamModeGuide`，四種組合都是常數拼接）放進系統提示（Claude
  `--append-system-prompt`、Codex `-c developer_instructions="…"`）；只在啟動（新開、接續、daemon 接回）時當參數帶入，
  不送字進 PTY、不在對話中途出現，hub／daemon 只收布林，見下方「團隊模式」一節；
  加開申請（2026-11-13，CONTRACTS §23）：隊長超過人數或頻率上限時改成向 GM 申請；GM 按同意才開成員，結果用固定英文一行（`[Agent Board] …`）經 SafeDelivery 告訴隊長，不呼叫模型；
  一鍵 git init（2026-11-13，CONTRACTS §24）：GM（owner）在網頁按確認後，daemon 在那個資料夾跑固定的 git 指令（`init`、`symbolic-ref`、`ls-files`、`config`、`add -A`、`commit`、`rev-parse`），走 `worktree.ts` 既有的 `git()` 呼叫點（`daemon/src/gitInit.ts` 只 import 它，`CALL_SITES` 不變，仍是 45 處）；不設 remote、不 push、不送任何字進 PTY。團隊「共用資料夾」只是 hub 的設定與固定的工具回傳文字；
  `release_member` 走 hub 既有的封存流程（停 session、暫停交接規則），不送任何字進 PTY。
  全域搜尋（P3 項目三，快速層與 2026-11-09 的深層）只讀資料、回片段，不送任何字進 PTY、不呼叫模型。
  用量詳情（2026-11-09）沿用原本的用量統計：daemon 只讀本機對話紀錄檔算 token，hub 只存每台最新一筆，不送任何字進 PTY、不呼叫模型。
  daemon 不會自己產生 prompt。
  Codex 節點（2026-11-10，CONTRACTS §19）：Codex CLI 和 `claude` 一樣是使用者自己登入的官方互動式 CLI，由 daemon
  開在 PTY 裡（同一支 `session.ts`、同一個 `node-pty` 呼叫點），送進去的字是上面同樣的來源（使用者打的、新增 session
  時填的第一個指令——Codex 用官方的 `codex [PROMPT]` 帶入）。不用 `codex exec`／`review` 等非互動子指令，不帶
  `OPENAI_API_KEY`、不讀 `~/.codex/auth.json`。hook 只回權限決定（allow／deny），不輸出 `additionalContext`。
  發版與自動更新（2026-11-11，CONTRACTS §21）：hub 用已登入的 `gh`（子程序）查／下載 GitHub Release，daemon 只向
  已配對的 hub 下載成品、啟動獨立的更新程式（裝新版、重啟服務、健康檢查、回滾）。不送任何字進 PTY、不呼叫模型；
  更新失敗的推播只帶機器名稱、版本與原因代碼。
  Node（2026-11-11，CONTRACTS §21.10）：0.1.1 曾在建置時從 nodejs.org 下載 Node 放進發布檔；0.1.2 拿掉，建置與
  執行都不再下載 Node，服務用各機的系統 node。install.sh 驗下載內容改用系統的 `shasum`／`sha256sum`。
  用量歷史（2026-11-21，CONTRACTS §28）：daemon 多掃同一批本機對話紀錄的全部日子（增量快取只存數字），hub 每天存「機器 × 日期 × 來源 × 模型」的 token 數；不送任何字進 PTY、不呼叫模型、不讀 `auth.json`。
  Codex 第二輪（2026-11-12，CONTRACTS §22）：Codex 用量只讀 `$CODEX_HOME/sessions/` 的對話紀錄（不碰 `auth.json`）；
  Codex 也掛派工 MCP（同一支 server、`-c` 帶入，見下）；**交叉審查**是唯一用非互動模式開 CLI 的地方
  （`claude -p`、`codex exec`，唯讀），只能由 GM 在網頁按確認或隊長呼叫 `request_review` 觸發，見「交叉審查」一節。

## 重跑

```sh
corepack pnpm build:release   # 先打包，檢查才會掃 release/agent-board
corepack pnpm check:no-llm    # scripts/check-no-llm.mjs
```

通過時印出 `通過：沒有 LLM 呼叫；對外連線與終端機輸入共 29 處，都在審查清單內。`（2026-11-08 P3 項目一後重跑；進度卡沒有新增呼叫點，數字與 main 相同。2026-11-09 P3 ③b 深層搜尋後先跑 `build:release` 再重跑：原始碼 244 檔、第三方套件 134 個、發布檔 25 檔，仍是 29 處——深層搜尋沒有新的連線、行程或送字寫法，`CALL_SITES` 不用改。2026-11-10 session host 拆分後 35 處，審查修正加 `processCheck.ts` 後 36 處——`node-pty` 從 `session.ts` 搬到 `pty.ts`，新增 session host 的 socket、PTY、送字與 daemon 拉起 host 的 `launchctl`，見下表）
2026-11-12 Windows 上線前必修（CONTRACTS §20.7）後 42 處：新增 `scripts/lib/process-start.mjs` 的 `child-process`（安裝程式判斷 agent 還在不在，只讀程序啟動時間：`ps -o lstart=`、Windows 的 PowerShell `Get-Process`）；`processCheck.ts` 多了 Windows 的 PowerShell 查詢（同一個呼叫點）。session host 與 hook／MCP socket 改成挑戰／回應（`@agent-board/protocol/local-auth`，只用 `node:crypto` 算 HMAC），連線的位置沒變、不連網路、不送字進 PTY。hub 的「允許自動更新」只改 settings 與發目標，沒有新的連線。同日審查修正後 43 處：新增 `packages/session-host/src/endpoint.ts` 的 `child-process`（Windows 的資料夾 ACL：System32 的 `whoami /user` 取自己的 SID、`icacls` 拿掉繼承只給自己與 SYSTEM，只在本機改權限）；`processCheck.ts` 改成非同步、一次查完（`ps -o pid=,lstart= -p<清單>`、PowerShell 用絕對路徑），同一個呼叫點；session host 與 hook server 遇到同名 pipe 已開時用本機 socket 請對方證明身分（`proveHost`／`proveDaemon`，連線位置沒變）；`daemon.alert` 走既有的 hub WebSocket。
2026-11-17 Windows 自動更新修正（CONTRACTS §20.7「停服務」）後 46 處：新增 `scripts/lib/service-processes.mjs` 的 `child-process`（安裝程式停 Windows 服務時找出並結束還活著的服務程序，只在本機）。
2026-11-19 下載續傳（CONTRACTS §21.12）後仍 46 處：daemon 下載成品的 `fetch` 從 `selfUpdate.ts` 搬到 `releaseDownload.ts`（同一個 hub、同一個機器 token，多了 `Range` 標頭），沒有新的連線對象。
2026-11-21 用量歷史（CONTRACTS §28）後仍 46 處：daemon 的 `usageHistory.ts` 只讀本機對話紀錄檔（Claude 的 `<帳號設定目錄>/projects/`、Codex 的 `$CODEX_HOME/sessions/`，和原本的用量統計同一批檔，不碰 `auth.json`），用 `node:fs` 讀檔、`node:crypto` 算雜湊，把彙總數字寫進 daemon 資料夾的快取檔；結果放進既有 `usage` 訊息的 `history` 欄位，走原本的 hub WebSocket。hub 只把數字寫進自己的 `usage_history` 表、`GET /api/usage/history` 只讀資料表與記憶體。同日審查修正加了 hub → daemon 的 `usage.historyAck`（寫入結果，走同一條 WebSocket）。沒有新的連線、行程或送字寫法，不送任何字進 PTY、不呼叫模型，`CALL_SITES` 不用改。
2026-12-06 新版提示（CONTRACTS §34）多 1 處：`packages/web/src/shared/newVersion.ts` 的 `fetch`（同源 `GET /index.html` 比對主程式、`GET /api/health` 讀版本號，見上表；12/07 改判斷方式，仍是同一處）。
2026-12-07 發布檔簽章（CONTRACTS §21.13）後 48 處（和 main 相同）：hub 驗簽是本機 `node:crypto`，沒有新的連線或子程序；釘了公鑰時 `gh release download` 才多下載 `SHA256SUMS.sig`（同一個呼叫點）。新增的 `scripts/release-sign.mjs`（Release workflow 的 publish 步驟）與 `scripts/release-signing-keygen.mjs`（GM 本機產生金鑰）只用 `node:crypto`、`node:fs`，不連網、不開子程序、不隨發布檔出貨。

這支腳本做三件事（任何一項不符就結束碼 1）：

1. 在自己的原始碼（`packages/*/src`，不含測試；會進發布檔的 `scripts/installer.mjs`、
   `install.sh`、`install.ps1`、`fix-node-pty.mjs`、`scripts/lib`）、所有散布的第三方套件
   （134 個，約 2400 個 `.js/.cjs/.mjs/.json` 檔）、`release/agent-board` 的每個檔案裡，
   找 LLM 服務的網址與 SDK：`api.anthropic.com`、`@anthropic-ai/`、`anthropic-version`、
   `/v1/messages`、`/v1/complete`、`/v1/chat/completions`、`/v1/responses`、`/v1/embeddings`、
   `api.openai.com`、`openai.azure.com`、`from 'openai'`、`generativelanguage.googleapis.com`、
   `aiplatform.googleapis.com`、`bedrock-runtime`、Mistral、Cohere、Groq、OpenRouter、DeepSeek、
   xAI、Together、Hugging Face Inference、Ollama（`localhost:11434`）。
2. 列出原始碼裡每一處對外連線、開行程、把字送進終端機的寫法（`fetch(`、`new WebSocket(`、
   `child_process`、`node-pty`、`node:http/https/net/tls/dgram` 的值匯入、`sendNotification(`、
   `systeminformation`、`XMLHttpRequest/sendBeacon/EventSource`、非相對路徑的動態 `import(`、
   `.pty.write(`、`type: 'terminal.input',`、`.sendPrompt(`），和腳本裡的 `CALL_SITES` 清單比對。
   多出沒審查過的位置就失敗。
3. daemon 給 `claude` 的參數只能是 `--resume`、`--session-id`、`--permission-mode`、
   `--disallowedTools`、`--model`、`--effort`、`--fallback-model`（2026-11-17 加，CONTRACTS §26）、`--append-system-prompt`（2026-11-21 加，§27 團隊模式；值只能是 `teamModeGuide(input.teamLead)`，3d 檢查）、`--mcp-config`、`--allowedTools`、`--name`（以及探測版本用的 `--version`、偵測認得哪些參數用的 `--help`（2026-11-17 加，§26.10：只印說明就結束，不開對話、不呼叫模型）），daemon 原始碼不得出現 `-p`／`--print`（非互動模式會直接
   耗用模型）。另外確認 `--allowedTools` 只會列 agent-board 自己的工具：protocol 的 `DispatchTool`＋`MemoryTool`
   必須正好是審查過的 7 個（`AGENT_BOARD_TOOLS`；2026-11-10 加 `release_member`），daemon 一律用 `mcp__agent-board__<tool>` 組全名（2026-11-08 加）。
   codex（2026-11-10 加，3c）：`packages/daemon/src/codex.ts` 與 `packages/protocol/src/codex.ts` 裡的參數只能是
   `resume`、`-s`、`-a`、`-m`、`-c`、`--dangerously-bypass-hook-trust`、`--dangerously-bypass-approvals-and-sandbox`
   （`CODEX_FLAGS`），不得出現 `exec`、`e`、`review`、`--json`、`-o`／`--output-last-message`（非互動模式會直接耗用模型）；
   daemon 原始碼不得出現 `codex exec`。開 codex 和開 claude 是同一個 `node-pty` 呼叫點（`session.ts`），
   探測版本是 `resources.ts` 既有的 `child_process`（多跑一次 `codex --version`），所以 `CALL_SITES` 沒有新增項目，仍是 29 處。

另外 `eslint.config.js:17-18` 用 `no-restricted-imports` 擋 `@anthropic-ai/*` 與 `openai`，
`corepack pnpm lint` 會跑。發布檔的第三方套件清單怎麼算見 `scripts/release-shipped.mjs`
（和 THIRD_PARTY_NOTICES.md 共用同一份清單）。

## 方法

1. 讀 DISPATCH §1.3、§6、§10。
2. 在 `packages/*/src` 用 grep 找出所有對外連線、開行程、送字進 PTY 的位置，逐一讀程式碼追到
   資料來源（下表）。
3. `corepack pnpm build:release` 打包，在 `release/agent-board`（hub、daemon、hook 打包檔、
   網頁 `web/dist/assets/*.js`、`sw.js`）grep LLM 網址與關鍵字，並列出所有出現的 `http(s)://` 主機。
4. 用 `npm ci --ignore-scripts` 在暫存資料夾裝發布檔的 `package-lock.json`（17 個套件），一起 grep。
5. 用 esbuild metafile 與 vite sourcemap 列出實際打包進去的套件，連同它們宣告的依賴一起掃。
6. 把以上寫成 `scripts/check-no-llm.mjs`，在本機跑過、通過。

### 打包檔 grep 結果

`vertex`、`googleapis`、`BEDROCK` 有出現，逐一確認都不是 LLM：

| 出現位置                                                              | 實際內容                                                           |
| --------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `web/dist/assets/index-*.js` 的 `vertex`／`VERTEX`                    | xterm WebGL 的 `VERTEX_SHADER`、`createVertexArray`                |
| `daemon/dist/index.mjs` 的 `Vertex`                                   | systeminformation 的 PCI 廠商表 `"Vertex International, Inc."`     |
| `daemon/dist/index.mjs` 的 `BEDROCK`                                  | daemon 自己的註解：保留使用者的 `CLAUDE_CODE_USE_BEDROCK` 環境變數 |
| `hub/dist/main.mjs` 的 `fcm.googleapis.com`、`android.googleapis.com` | web-push 判斷推播 endpoint 是不是 Google FCM／GCM                  |

打包檔裡其他網址都是註解或錯誤訊息裡的文件連結（json-schema.org、github.com、tools.ietf.org、
fastify.dev、react.dev、reactflow.dev、systeminformation.io 等），不是程式會連的位置。hook 打包檔
與 `sw.js` 沒有任何網址。

## 對外連線與行程（全部）

| 位置                                                                   | 做什麼                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 連到哪                                                                                                                                                               |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/daemon/src/pair.ts:52`                                       | `fetch` 交換配對碼                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 使用者用 `--hub` 指定的 hub                                                                                                                                          |
| `packages/daemon/src/hubClient.ts:109`                                 | `ws` 連線，斷線重連                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 配對時存下的 hub 網址                                                                                                                                                |
| `packages/daemon/src/pty.ts`（`localPtyBackend`）                      | `node-pty` 開 `claude`／`codex`（見下節；2026-11-10 從 `session.ts` 搬過來，參數照舊由 `buildClaudeArgs`／`buildCodexArgs` 產生）                                                                                                                                                                                                                                                                                                                                                                                                                                            | 本機行程                                                                                                                                                             |
| `packages/session-host/src/server.ts`（session host）                  | 2026-11-10 session host 拆分（CONTRACTS §20）：`net` 聽本機 Unix socket／named pipe（token 驗證），`node-pty` 開 daemon 給的指令與參數（同上），把 daemon 轉來的輸入原樣寫進 PTY。不連網路、不解析畫面、不產生任何文字                                                                                                                                                                                                                                                                                                                                                       | 本機 socket／本機行程                                                                                                                                                |
| `packages/session-host/src/client.ts`                                  | daemon 用 `net.connect` 連 session host                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 本機 Unix socket／named pipe                                                                                                                                         |
| `packages/daemon/src/sessionHostLauncher.ts`                           | 連不上 session host 時跑 `launchctl kickstart gui/<uid>/<label>`／`systemctl --user start`／`schtasks /Run` 拉起它（服務名稱由安裝程式設定）；機器面板按「重啟 session host」（hub 送 `sessionHost.restart`，owner＋確認，事故 9）時跑 `launchctl kickstart -k gui/<uid>/<label>`／`systemctl --user restart <服務>`（Windows 改由 `hostProcesses.ts`；服務名稱只收 `[\w.-]+`）；Windows 收掉 host 後 /Run 沒起來時跑一次 `schtasks /End /TN <服務>` 再 /Run                                                                                                                 | 本機行程                                                                                                                                                             |
| `packages/daemon/src/hostProcesses.ts`                                 | Windows（事故 6 後續，CONTRACTS §20.8）：找出這份安裝的 session host 程序——System32 的 `powershell.exe -NoProfile -NonInteractive` 跑 `Get-CimInstance Win32_Process` 只讀 pid、父 pid、指令列；只認 node 直接跑 `<安裝根目錄>\…\session-host\dist\main.mjs` 的；面板「重啟 session host」或 daemon 判定 host 不能用（有節流）時用 System32 的 `taskkill /PID <pid> /T /F` 結束它們。測試在 Mac／Linux 用 `ps -o pid=,ppid=,args=`                                                                                                                                           | 本機行程                                                                                                                                                             |
| `packages/daemon/src/processCheck.ts`                                  | 重開 session 前確認上一個 agent 還在不在：`ps -o lstart= <pid>` 讀程序啟動時間（只讀）；Windows 用 `powershell.exe -NoProfile -NonInteractive` 跑 `Get-Process -Id <pid>` 取啟動時間（只讀，2026-11-12 N2）。`scripts/lib/process-start.mjs`（安裝程式的 `busySessions`）是同一套                                                                                                                                                                                                                                                                                            | 本機行程                                                                                                                                                             |
| `packages/daemon/src/resources.ts:36`                                  | `nvidia-smi --query-gpu=… --format=csv,noheader,nounits`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 本機行程                                                                                                                                                             |
| `packages/daemon/src/resources.ts:51`                                  | `systeminformation` 的 `currentLoad()`、`mem()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 本機（讀系統資訊；套件裡其他會連網的函式沒有被呼叫）                                                                                                                 |
| `packages/daemon/src/resources.ts`                                     | `claude --version`（探測版本，不送 prompt）；`claude --help`（2026-11-17，§26.10：解析認得的 `--effort`／`--fallback-model`，開機與 claude 版本變了時各跑一次，只印說明）；`codex --version`、`codex debug models`（2026-11-18，§26.11：模型目錄，不推論但 codex 會用使用者登入向 OpenAI 更新目錄，見下方 Codex 一節）                                                                                                                                                                                                                                                       | 本機行程（`codex debug models` 由 codex 自己用使用者登入連 OpenAI 更新目錄，不是推論）                                                                               |
| `packages/daemon/src/worktree.ts:11`                                   | `git`（`rev-parse`、`worktree add/remove`、`branch -d` 等；2026-11-13 起也跑一鍵 git init 的 `init`／`add -A`／`commit`，`daemon/src/gitInit.ts` 呼叫，只在本機、不連 remote），`GIT_TERMINAL_PROMPT=0`                                                                                                                                                                                                                                                                                                                                                                      | 本機行程                                                                                                                                                             |
| `packages/daemon/src/sessionFiles.ts:47`                               | 只執行 `git`（`status --porcelain -z`，刪除前檢查 worktree 有無改動），`GIT_TERMINAL_PROMPT=0`，2026-11-05 Lead 審查                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 本機行程                                                                                                                                                             |
| `packages/daemon/src/hookServer.ts:40`                                 | `net.connect` 探測舊的 socket 是否還有人在聽                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 本機 Unix socket／named pipe                                                                                                                                         |
| `packages/hook/src/cli.ts:67`、`:85`                                   | `net.connect` 把 hook 事件交給 daemon                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | daemon 的本機 socket（環境變數給的路徑）                                                                                                                             |
| `packages/hook/src/mcp.ts`（`callDaemon`）                             | 派工 MCP server（stdio，claude 啟動的子行程）：`net.connect` 把工具呼叫原樣交給 daemon，2026-11-06 審查。自己不產生任何文字，回覆只是 hub 給的結果                                                                                                                                                                                                                                                                                                                                                                                                                           | daemon 的本機 socket（MCP 設定檔 env 給的路徑）                                                                                                                      |
| `packages/hub/src/push.ts:31`                                          | `web-push` 送推播                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 瀏覽器訂閱時給的推播服務 endpoint（Apple／Google／Mozilla）。內容加密，只有 session id、名稱、狀態、時間（`push.ts:67-73`），不含終端機內容；`push.ts:76` 擋內網位址 |
| `packages/hub/src/config.ts`、`auth.ts`                                | 只用 `node:net` 的 `BlockList`、`isIP` 判斷位址                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 不連線                                                                                                                                                               |
| `packages/web/src/shared/hubBackend.ts:57`                             | `fetch` 呼叫 REST API                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 同源（相對路徑）                                                                                                                                                     |
| `packages/web/src/shared/hubBackend.ts:153`                            | WebSocket                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 同源 `location.host`                                                                                                                                                 |
| `packages/web/src/shared/newVersion.ts`（`fetchHealth`）               | 2026-12-06 新版提示（CONTRACTS §34）：`fetch` 同源 `GET /index.html` 與 `GET /api/health`（不需登入；首頁只比對 module script 路徑，health 只取版本號），開頁、連線恢復、切回前景、每 10 分鐘各一次；不送任何字                                                                                                                                                                                                                                                                                                                                                              | 同源（相對路徑）                                                                                                                                                     |
| `scripts/installer.mjs`（隨發布檔散布）                                | `npm ci`、`launchctl`／`systemctl`／`loginctl`／`schtasks`、`node -e` 載入原生模組自我檢查、`daemon pair`；`fetch` 等本機 hub 起來（`/api/auth/status`）；`net.createServer` 找空的埠                                                                                                                                                                                                                                                                                                                                                                                        | 本機與 npm registry                                                                                                                                                  |
| `packages/hub/src/release.ts`（`execGh`）                              | 2026-11-11 發版與自動更新（CONTRACTS §21）：hub 機器上**已登入**的 `gh` CLI（子程序）：`gh auth status`、`gh release list --repo <repo> --json …`、`gh release download v<版本> --pattern …`。子程序環境拿掉 `GH_TOKEN`／`GITHUB_TOKEN`／`GH_ENTERPRISE_TOKEN`／`GITHUB_ENTERPRISE_TOKEN`，hub 不讀任何權杖檔，gh 只能用自己登入時存的憑證。只下載成品、`SHA256SUMS` 與 `SHA256SUMS.sig`（2026-12-07 發布檔簽章，CONTRACTS §21.13：同一個 `gh release download` 多一個 `--pattern`），驗 SHA-256，釘了公鑰時再用 `node:crypto` 本機驗 Ed25519 簽章；不送任何資料、不呼叫模型 | GitHub（Releases，經 gh）                                                                                                                                            |
| `packages/hub/src/server.ts`（`GET /api/releases/:version/:platform`） | daemon 下載成品：機器 token 驗證，只回 `<dataDir>/release-cache/` 裡驗過 SHA-256 的檔案（hub 代轉，其他機器不放 GitHub 權杖）                                                                                                                                                                                                                                                                                                                                                                                                                                                | 無（回應 daemon）                                                                                                                                                    |
| `packages/daemon/src/selfUpdate.ts`、`releaseDownload.ts`              | 自動更新：`fetch`（`releaseDownload.ts`，2026-11-19 起續傳、停滯偵測，CONTRACTS §21.12）用機器 token 向已配對的 hub 下載成品（驗 SHA-256）；系統 `tar -xf` 解壓；以 detached 方式啟動新版裡的 `node scripts/updater.mjs`（不送字進 PTY、不碰 agent）                                                                                                                                                                                                                                                                                                                         | 已配對的 hub                                                                                                                                                         |
| `scripts/updater.mjs`（隨發布檔散布）                                  | 獨立更新程式：跑新版的 `installer.mjs install`／`switch`、舊版 hub 的 `schema-version`；`fetch` 只連本機 hub 的 `/api/health` 做健康檢查；用目前這版的 better-sqlite3 備份 hub.db                                                                                                                                                                                                                                                                                                                                                                                            | 本機 hub                                                                                                                                                             |
| `scripts/lib/service-processes.mjs`（隨發布檔散布）                    | 2026-11-17 Windows 停服務（CONTRACTS §20.7）：`schtasks /End` 收不掉 cmd 底下的 node，安裝程式讀程序清單（`ps -axww -o pid=,args=`；Windows 用絕對路徑的 PowerShell `Get-CimInstance Win32_Process`，只讀）找出指令列含服務入口檔的程序並結束它（`process.kill`、session host 用 `taskkill /PID <pid> /T /F`）。不送字進 PTY、不連網路                                                                                                                                                                                                                                       | 本機行程                                                                                                                                                             |
| `scripts/install.sh:137`、`install.ps1:79`                             | 下載發布檔與 `.sha256`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `AGENT_BOARD_RELEASE_URL`（預設 GitHub Releases）                                                                                                                    |
| `scripts/install.sh`（偵測到 `AGENT_BOARD_SESSION_ID` 時）             | `node -e` 用 `child_process.spawn` 以 `detached` 重跑 `sh install.sh` 自己，輸出寫到本機紀錄檔，2026-11-06 Lead 審查                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 本機行程                                                                                                                                                             |

hub 的 CSP 限制網頁只能連自己（`packages/hub/src/server.ts:76-87`：`default-src 'self'`、
`connect-src 'self'` 加上同主機的 ws/wss），網頁就算被注入也連不到外部 LLM。
service worker（`packages/web/src/flows/pwa/sw.js`）只處理 `install`、`activate`、`push`、
`notificationclick`，沒有 `fetch`。

安裝時 `npm ci` 會跑原生模組的安裝腳本（`argon2`：`node-gyp-build`；`node-pty`：
`scripts/prebuild.js || node-gyp rebuild`），沒有預編譯檔時 node-gyp 會從 nodejs.org 下載
Node 標頭檔。這是 npm 的行為，和 LLM 無關。

## Claude 的唯一使用方式：PTY 裡的 `claude`

- 執行檔：`AGENT_BOARD_CLAUDE_BIN`，預設 `claude`（`packages/daemon/src/config.ts:59`），開之前
  在 PATH 找到實際檔案（`packages/daemon/src/daemon.ts:94`）。
- 參數：`buildClaudeArgs`（`packages/daemon/src/session.ts:60-77`）只會產生
  `--resume <id>` 或 `--session-id <uuid>`、`--permission-mode <mode>`、唯讀 session 才有的
  `--disallowedTools Edit Write NotebookEdit`（只減少能用的工具）、可選的 `--model <name>`、
  可選的 `--effort <low|medium|high|xhigh|max>` 與 `--fallback-model <name>`（2026-11-17，CONTRACTS §26：強度只收白名單、
  模型名稱只收安全字元 `MODEL_NAME_RE`，只改用哪個模型、想多深，不放寬工具或權限）、
  團隊模式（2026-11-21，§27）才有的 `--append-system-prompt <固定守則>`（值只能是 `teamModeGuide(...)`，見「團隊模式」一節）、
  `--name <name>`，以及「允許 session 派工」或「讓 session 讀寫進度卡」開著時的 `--mcp-config <daemon 產生的設定檔>` 與
  `--allowedTools <開著的功能的工具全名>`（派工 5 個、進度卡 2 個，最多 7 個，全部是 `mcp__agent-board__*`；
  MCP server 是本機的 `agent-board-mcp`，只連 daemon 的 socket；兩個設定都關就完全不掛；
  不加 `--strict-mcp-config`，使用者自己的 MCP 設定照舊；只允許 agent-board 自己的工具，不放寬別的）。
  沒有 `-p`／`--print`，所以永遠是互動模式，等使用者輸入。
  `packages/daemon/src/misc.test.ts:129` 有測試。
- 環境：繼承 daemon 的環境，拿掉 Claude Code session 標記與機器 token（`daemon.ts:47-58`、
  `:570-576`），加上 hook 的 socket 路徑與 session id、`TERM`、可選的 `CLAUDE_CONFIG_DIR`
  （`daemon.ts:578-591`）。**不設定** `ANTHROPIC_API_KEY`、`ANTHROPIC_BASE_URL` 等，所以模型
  呼叫由使用者自己登入的 `claude` 決定，中控台不代理、不轉送。
- hook：daemon 寫進 `<cwd>/.claude/settings.local.json` 的只有 `type: 'command'` 的
  `agent-board-hook <事件>`（`packages/hook/src/settings.ts:43-53`）。沒有 `type: 'prompt'`
  （那種 hook 會讓 Claude Code 另外呼叫模型）。hook 的輸出只有權限決定
  （`packages/hook/src/cli.ts:37-40`、`packages/daemon/src/approvals.ts:77-86`），不加
  `additionalContext`，不會往對話裡塞字。

## Codex 的唯一使用方式：PTY 裡的 `codex`（2026-11-10）

- 執行檔：`AGENT_BOARD_CODEX_BIN`，預設 `codex`（`packages/daemon/src/config.ts`）。開機時跑一次 `codex --version`
  探測版本（`resources.ts` 的 `probeCodex`，不送 prompt），找不到就不回報、不能開 Codex session。
- **模型目錄（2026-11-18，CONTRACTS §26.11）**：開機後在背景（不擋 hub 連線）、`codex --version` 變了、或上次沒抓到時跑 `codex debug models`
  （`resources.ts` 的 `probeCodexModels`），失敗再跑 `codex debug models --bundled`。跑之前先跑 `codex debug models --help`，說明裡要有
  「model catalog」才繼續：沒有 `debug` 子指令的舊版 codex 會把 `debug` 當成第一句 prompt（`codex [PROMPT]`），不能直接跑。這兩個子指令只印模型目錄 JSON 就結束，
  **不開對話、不做模型推論、不送 prompt**。但 `debug models`（不加 `--bundled`）**會連網**，實測證據（codex-cli 0.167.0，開發機）：
  - `codex debug models --help`：`--bundled  Skip refresh and dump only the bundled catalog shipped with this binary`（預設會 refresh）。
  - 第一次跑 612ms，`~/.codex/models_cache.json` 的修改時間變成那一刻（只看 mtime，沒讀內容）；`--bundled` 18ms；
    再跑一次 19ms（用快取）。把 `HTTPS_PROXY`／`HTTP_PROXY`／`ALL_PROXY` 指到不通的位址再跑：照樣成功、輸出與快取相同。
  - 輸出內容和 `--bundled` 不同（多了 `gpt-6.2-*`、`gpt-reserve`，少了 `gpt-5.5` 等），表示目錄依帳號從伺服器來。
  - 執行檔字串有 `https://chatgpt.com/backend-api/codex`、`codex.remote_models.fetch_update.duration_ms`、
    `models cache: provider or auth identity mismatch`：codex 用使用者自己的登入向 OpenAI 抓目錄並寫進自己的快取。

  也就是說：這是 codex 自己（用使用者的登入）向 OpenAI 拿模型清單，和 Codex App 開啟時更新選單同一件事；中控台不經手
  憑證、不讀 `~/.codex`、不代理連線。結果只留 slug／顯示名稱／預設強度／支援強度／visibility（`parseCodexModelCatalog`），
  輸出超過 8MB 當抓不到。執行用 `runCodexProbe`：stdin 不接、stderr 不留、逾時（`--help` 5 秒、目錄 8 秒）或輸出超量時整個程序群組
  收掉（Windows `taskkill /T /F`）。`scripts/check-no-llm.mjs` 用 `scripts/no-llm-codex-probe.mjs` 逐字比對 `resources.ts` 裡跑 codex 的
  參數陣列（`CODEX_PROBE_ARGS`：`['--version']`、`['debug', 'models', '--help']`、`['debug', 'models']`、`['debug', 'models', '--bundled']`），
  `runCodexProbe` 只能傳這些常數、只能在 `resources.ts` 裡呼叫，不准別的寫法；`scripts/no-llm-codex-probe.test.mjs` 用違規片段確認檢查會失敗。
  `child_process` 呼叫點仍是 `resources.ts` 既有那一處（多了 spawn 與逾時時的 `taskkill`，同一個檔、同一個 import），`CALL_SITES` 沒有新增。

- 參數：`buildCodexArgs`（`packages/daemon/src/codex.ts`）只會產生 `resume <thread id>`（接回使用者自己的對話）、
  權限換算的 `-s <sandbox> -a <approval>` 或 `--dangerously-bypass-approvals-and-sandbox`（使用者選了 bypass）、
  可選的 `-m <model>`、可選的 `-c model_reasoning_effort="<minimal|low|medium|high|xhigh|max|ultra>"`（2026-11-17 §26 白名單；2026-11-18 §26.11 加到 ultra，並和那個模型在目錄裡支援的級別取交集）、`--dangerously-bypass-hook-trust`（只讓這次啟動跳過 hook 信任確認）、每個 hook 事件一個
  `-c hooks.<Event>=[{hooks=[{type="command",command="agent-board-hook --agent codex --session <id> --socket <path> <Event>",…}]}]`，以及新對話時
  `--` 後面使用者填的第一個指令。沒有 `exec`，所以永遠是互動式 TUI，等使用者輸入。`codex.test.ts` 有測試。
- hook：只有 `type = "command"`，不用 `prompt`／`agent`／`mcp_tool` 型別（`prompt`／`agent` 會讓 CLI 另外呼叫模型）。
  hook 的輸出只有權限決定（`codexHookOutput`），不輸出 `additionalContext`、`systemMessage`，Stop 不回 `decision: block`
  （那會把 reason 當新的使用者 prompt 送進去）。
- 環境：同 claude（拿掉 session 標記與機器 token），不設 `CLAUDE_CONFIG_DIR`，也不設 `OPENAI_API_KEY`、
  `OPENAI_BASE_URL`、`CODEX_API_KEY`，模型呼叫由使用者自己登入的 `codex` 決定。daemon 不寫 `~/.codex`、不建專案 `.codex`、
  不讀 `auth.json`；重啟接回時只列出 `$CODEX_HOME/sessions`（預設 `~/.codex/sessions`）底下的檔名、掃一次，找 thread 的
  對話紀錄是否存在（不讀檔案內容）。開 Codex 前只檢查 cwd 到 repo 根目錄的 `.codex/hooks.json`、`.codex/config.toml`
  在不在（不讀內容），有就不開。

## 交叉審查：唯一的非互動 CLI（Codex 第二輪，2026-11-12）

GM 決定（`docs/codex-round2-spec.md` §1）：交叉審查是 daemon 在 GM 或隊長**明確要求**時，於那台機器上開使用者自己
登入的官方 CLI，吃使用者自己的訂閱額度——性質和開一個 session 相同。中控台本身仍不呼叫任何模型 API、不帶 API key、
不讀憑證。

- **呼叫點只有一個檔**：`packages/daemon/src/review.ts`（`ReviewRunner.runSide`，`child_process.spawn`）。
  - Claude：`claude -p --output-format json --restricted --tools Read,Grep,Glob --allowedTools Read Grep Glob --disallowedTools Bash Edit MultiEdit Write NotebookEdit WebFetch WebSearch Task mcp__* --strict-mcp-config --mcp-config '{"mcpServers":{}}' --permission-mode plan --no-session-persistence [--model …]`。
  - Codex：`codex exec --json -s read-only -c approval_policy="never" --skip-git-repo-check --ephemeral [-m …] [-c model_reasoning_effort="…"] -`。
  - 兩邊都唯讀：Claude 用 `--restricted`（不讀專案設定檔與 hooks、拿掉跑指令的工具）、只給 Read／Grep／Glob、
    明列拒絕、不載任何 MCP、plan 模式、不留紀錄；Codex 唯讀沙盒、從不詢問、不留紀錄，repo 有自己的 `.codex` hook 就不跑。
    `check:no-llm` 用白名單檢查參數與 `-c` 的值（2026-11-13 審查 S2、W8）。prompt＝固定審查指示（`protocol/src/review.ts`
    `REVIEW_INSTRUCTIONS`）＋daemon 自己用 git 產生的 diff，經 stdin。逾時 10 分鐘整組結束。
  - 環境同開 session（`childEnv`：拿掉 daemon 自己的秘密），不加任何 API key、不改 `~/.claude`、`~/.codex`。
  - `packages/daemon/src/reviewDiff.ts` 只跑 `git`（`rev-parse`、`diff`、`ls-files`）讀變更，不改 repo。
- **觸發界線**：只能由使用者動作或隊長的 MCP 工具觸發，**不能由排程、規則或任何自動流程觸發**。整條路：
  - GM：網頁「確認送出審查」→ REST `POST /api/reviews/:id/start`（`rest.ts` 的 `reviewStart`）→
    `ReviewEngine.startReview`（`hub/src/reviews.ts`）→ WS `review.run`。之前的 `prepare` 只產生 diff，不跑模型。
  - 隊長：Claude／Codex 自己呼叫 `request_review`（理由必填、每隊每小時上限 `Settings.review.leadPerHour` 預設 3、
    推播通知 GM、audit `dispatch.review`）→ `dispatch.ts` 的 `requestReview` → `DispatchDeps.requestReview`
    （`hub.ts`）→ `ReviewEngine.requestByLead` → `startReview`。
  - daemon：只在收到 `review.run` 時（`daemon.ts` 的 `case 'review.run'`）呼叫 `ReviewRunner.run`。
  - hub 心跳只會把跑太久的審查**標成失敗**，不會開始任何審查；任務自動執行、交接規則、自動接續都碰不到這條路。
- **Codex 掛 MCP 預設關**（`Settings.codexMcp`，2026-11-13 審查 S3）：實測後才開。
- **檢查**：`scripts/no-llm-review-boundary.mjs`（`check:no-llm` 呼叫）把上面每個呼叫點列成白名單（檔案＋所在函式）：
  `.startReview(`、`.requestByLead(`、`.deps.requestReview(`、hub 送出的 `type: 'review.run',`、`.reviews.run(`、
  `new ReviewRunner(`。白名單以外出現、或呼叫點和所在函式開頭之間有 `setTimeout`／`setInterval`／`setImmediate`，
  一律失敗（2026-11-13 起 `.then`、`queueMicrotask`、`process.nextTick`、事件監聽也算延後觸發；並多檢查
  `onDispatchRequest`、`dispatch.handle`、`request_review` 的呼叫點）；`'-p'`／`'--print'`、`codex exec` 出現在 `review.ts` 以外的 daemon 檔案也失敗；`review.ts` 的參數只能是
  唯讀的那幾個（不能有 `bypassPermissions`、`acceptEdits`、`workspace-write`、`--dangerously…`），也不能有
  `setInterval`。`scripts/no-llm-review-boundary.test.mjs` 用假的違反（從心跳呼叫、包在計時器裡、自動流程檔呼叫、
  其他 daemon 檔帶 `-p`）確認抓得到。
- **結果**：兩邊的意見只存 hub `reviews` 表、給 GM 在網頁看；推播只說「審查完成」。隊長發起的，摘要（每邊「整體
  結論」那段的第一句，固定規則取字）用 SafeDelivery 送回隊長一次——這是新的一種送字來源（見下表），送回去不算新的派工、
  不觸發任何自動送字。

## Codex 掛 agent-board MCP（Codex 第二輪，2026-11-12）

Codex session 也掛同一支 `agent-board-mcp`（派工、進度卡、`request_review`）：`buildCodexArgs` 多帶
`-c mcp_servers.agent-board.command/args/env/enabled_tools/default_tools_approval_mode`（`protocol/src/codex.ts`
`codexMcpOverrides`）。env 和 Claude 的 `--mcp-config` 設定檔同一份（密鑰只有檔案路徑，不在 argv）；`enabled_tools`
只列開著的工具（同 `--allowedTools`，`check:no-llm` 確認它由同一份 `enabledTools` 組成）；`default_tools_approval_mode="approve"`
只作用在這個 server。不寫 `~/.codex`、不建專案 `.codex`。

## 團隊模式：啟動時帶的固定守則（2026-11-21，CONTRACTS §27）

GM 問「隊長每次都會記得叫隊友嗎？」——原本只有 Claude 自己用到 agent-board 工具才看得到守則。團隊模式讓使用者在
新增 session 時選擇「以隊長身分開」，啟動時就把守則交給 agent。

- **文字是什麼**：`packages/protocol/src/leadGuide.ts` 的 `TEAM_MODE_INTRO`、`TEAM_MODE_PRESET_MEMBERS`、`TEAM_MODE_RHYTHM`、
  `TEAM_MODE_FIXED_STAFF`、`TEAM_MODE_SMALL_WORK` 五段常數，`teamModeGuide({ autoStaff, presetMembers })` 只決定拼哪幾段
  （四種組合），沒有任何變數內容（不含使用者打的字、session 名稱、prompt、理由）。字元限制在英數、底線、空白與
  `. , : ; ' ( ) -`（`TEAM_MODE_GUIDE_CHARS`，測試檢查），Windows 經 `claude.cmd` 啟動時不會被 cmd.exe 拆壞。
- **誰產生**：寫死在程式裡，**不是 LLM 產生**，中控台沒有任何呼叫模型的地方（本文件其他各節不變）。
- **怎麼帶**：只在 daemon 組啟動參數時帶（`buildClaudeArgs` 的 `--append-system-prompt`、`buildCodexArgs` 的
  `-c developer_instructions="<tomlString(文字)>"`）。新開、`--resume`／`codex resume` 接續、daemon 重啟接回都帶，
  因為系統提示只對那次啟動有效。**不送字進 PTY**：不經 `ManagedSession.write`、`sendFirstPrompt`、SafeDelivery，
  不在對話中途出現，所以「送進 `claude` 的字從哪裡來」表沒有新增來源；也不用 hook `additionalContext`。
- **為什麼不違反承諾**：承諾是「中控台不呼叫 LLM、不主動送字」。這段文字和既有的 `--permission-mode`、`--disallowedTools`
  一樣是使用者選了選項後由中控台決定的**啟動設定**；Claude／Codex 仍只在使用者（或使用者啟用的規則）送字時才回合，
  中控台不會因為團隊模式多送任何一行。守則只是告訴隊長「先 `list_members`、照節奏開人／派工／封存、小事自己做」，
  真的開人仍要 Claude 自己呼叫 `spawn_member`，受原本的派工設定、人數上限、加開申請、權限上限管。
- **只收布林**：守則只看 hub 填的 `teamLead: { autoStaff, presetMembers }`（zod `.strict()`，多的欄位拒絕）；網頁送的
  `teamMode` 是布林，`SessionSpec.teamLead` 從 REST body 拿掉。Preset 隊員（審查 W2）是結構化列 `teamMembers`
  （名稱、角色、權限、模型、worktree），名稱只當 session 名稱，**不進守則**；守則只知道「有沒有開成隊員」這個布林。
  daemon 用這兩個布林選常數。使用者與網頁送不進任何文字到守則。
- **`check:no-llm`**：`CLAUDE_FLAGS` 加 `--append-system-prompt`；新增檢查 3d（`scripts/no-llm-team-mode.mjs`，審查 W1 收緊）：
  去掉註解、空白正規化後**整句比對**——`session.ts` 的 `'--append-system-prompt'` 只出現一次，而且整句是
  `args.push('--append-system-prompt', teamModeGuide(input.teamLead));`；`codex.ts` 的 `developer_instructions` 只出現一次，
  整句是 ``args.push('-c', `developer_instructions="${tomlString(teamModeGuide(input.teamLead))}"`);``；兩檔的
  `teamModeGuide(` 都只能呼叫這一次。另外鎖住 `teamModeGuide` 本身：簽名只收兩個布林、本體只能拼 `TEAM_MODE_*` 常數
  （沒有字串、樣板字串、其他識別字），每個 `TEAM_MODE_*` 只能是字串字面值用 `+` 串接；protocol 測試逐字比對四種組合與
  `fixtures/team-mode-guides.json`。反例（`+ input.name`、樣板字串、多帶一次、換值、簽名多收文字）在
  `scripts/no-llm-team-mode.test.mjs`（列進 `test:install`）一定失敗。Codex 的 `-c` 本來就在允許清單。
  `CALL_SITES` 不變（沒有新的連線、行程或終端機輸入點）。
- Codex 的 `-c developer_instructions` 會取代使用者自己在 config.toml 設的同名鍵（只在這次啟動）；codex 低於 0.167.0 不帶。
- 一建立就成為團隊、照 Preset 開隊員（hub 在建立隊長的同一個請求裡開好隊員，隊員沒有第一個指令、待命、不帶守則）、
  團隊變了或設定變了重新判斷要不要帶守則（`session.teamLead` 只改 daemon 本機清單）都不送字、不呼叫模型。

## 每日摘要與閒置提醒：只讀既有資料（2026-12-06，CONTRACTS §32、§33）

- 摘要（`GET /api/summary`）是 SQLite 查詢＋純函式計數（`protocol/src/summary.ts` `buildDailySummary`），不產生文字摘要、不呼叫任何模型、不寫任何東西；token 數字沿用既有的 `GET /api/usage`。
- 閒置提醒只讀網頁已有的 session 清單；一次封存是逐一呼叫既有的 `PATCH /api/sessions/:id { archived: true }`，不送任何字進終端機、不推播。
- 沒有新的 `fetch`／WebSocket／行程／送字位置（`check:no-llm` 的 46 處不變）。

## 送進 `claude` 的字從哪裡來（全部）

PTY 只有兩個寫入點：`ManagedSession.write`（`packages/daemon/src/session.ts:295`）與
`sendFirstPrompt`（`session.ts:376-377`）。往上追：

| 來源                                                           | 觸發者                                                                                                                                                                               | 位置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 網頁終端機按鍵                                                 | 使用者打字                                                                                                                                                                           | `packages/web/src/terminal/controller.ts:169` → hub `hub.ts:515-519`（先寫操作紀錄）→ daemon `daemon.ts:327-328`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 卡片指令框                                                     | 使用者按送出                                                                                                                                                                         | `packages/web/src/canvas/CommandInput.tsx:30`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 傳檔案後貼上路徑（2026-12-06，CONTRACTS §29）                  | 使用者把檔案拖進終端機、在終端機或指令框貼上截圖、或按 📎 選檔                                                                                                                       | 檔案走 REST `POST /api/sessions/:id/uploads`（hub `rest.ts` → `hub.ts` 的 `uploadFile` → daemon `upload.write`，`packages/daemon/src/uploads.ts` 存到 `<dataDir>/uploads/<sessionId>/`），**daemon 與 hub 都不送字**。全部傳完後由網頁把路徑「貼上」：有 xterm 時 `controller.ts` 的 `pasteText`（直接走既有的 `sendInput`，依終端機模式包 bracketed paste），沒有時 `hubBackend.ts` 的 `pasteToSession`（bracketed paste）。內容只有檔案路徑（`protocol/src/upload.ts` 的 `uploadPasteText`），**不送 Enter**，使用者自己打問題送出。傳完時對話框在等決定就不貼，等使用者按「貼上路徑」                                                                                                                                                                                                                                                               |
| 收件匣、審核頁、待處理回覆                                     | 使用者按送出                                                                                                                                                                         | `packages/web/src/flows/InboxPage.tsx:251`、`ReviewCards.tsx:301`、`InboxBoard.tsx:289`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 完成提示的 `/clear`                                            | 使用者按按鈕                                                                                                                                                                         | `packages/web/src/canvas/DoneHint.tsx:75`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 請隊長拆解（DISPATCH §6）                                      | 使用者按「請隊長拆解」                                                                                                                                                               | `packages/web/src/team/TaskBoard.tsx:265`（按鈕 `:292`），固定提示在 `team/decompose.ts` 的 `decomposePrompt`，送進**已存在**的隊長 session。提示多要求每項標上成員縮寫（`role`），回覆在前端依縮寫指派負責人，不另外送任何字                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 第一個指令                                                     | 使用者建立 session 時填（可從自己的範本帶入）                                                                                                                                        | `packages/web/src/flows/NewSessionPage.tsx:329` → hub `hub.ts:731-732`（寫操作紀錄）→ daemon `daemon.ts:415`，`SessionStart` 後送一次（`session.ts:372-379`），送出就清掉，重啟不會再送                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 團隊 Preset 的隊長第一個指令（P3 項目二，2026-11-08）          | 使用者在 Preset 填（存成 Preset／編輯 Preset），在預覽按「建立」或 Enter 套用                                                                                                        | `packages/web/src/team/PresetPicker.tsx` → `team/runPlan.ts`（只給隊長那一列）→ `createSession` 的 `firstPrompt`，之後同上一列。內容是 Preset 存的指令；勾了「附上進度卡」時前面加固定格式的一行 `[Progress card: <團隊>] Status: … \| Next: … \| Blockers: … \| GM notes: …`（`packages/protocol/src/presets.ts` 的 `leadFirstPrompt`／`progressCardLine`，取自 Preset 存的初始進度卡文字，清控制字元、不呼叫模型；沒有指令時不送）。Preset 存的交接規則與任務自動執行照存的開關建立，送字仍走下面「交接規則」「任務自動執行」兩列的路                                                                                                                                                                                                                                                                                                                |
| 送出第一個指令（P3 項目二，全部暫停中套用 Preset）             | 使用者在隊長卡片或團隊面板按「送出第一個指令」                                                                                                                                       | 暫停中套用時 `runPlan` 不帶 `firstPrompt`（daemon 的第一個指令不經暫停閘門，D7），指令只記在這台瀏覽器（`team/heldPrompts.ts`）。按下後 `team/HeldFirstPrompt.tsx` → `backend.broadcastToTeam`（點名隊長，P2 群發）→ hub `broadcast.ts` → `SafeDelivery` 的 `manual` 項目：只在隊長等輸入時送、忙就排隊、寫 audit `team.broadcast` 與 `terminal.input`。沒有新的送字寫法（`check:no-llm` 的清單不變）                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 交接規則                                                       | 使用者在團隊裡建立並啟用的規則（`on_done`／`on_file`／`on_fail`／`on_marker`）                                                                                                       | `packages/hub/src/handoff.ts` 的 `rulesFrom` 只取 `enabled` 的規則；排進共用的送字佇列 `packages/hub/src/delivery.ts`（`SafeDelivery`，`:113` 送文字、`:141` 送 Enter、`:142` 寫操作紀錄）。內容只有 `[Handoff]` 開頭的一句摘要、檔案路徑、分支名（`handoff.ts` 的 `handoffMessage`／`reportParts`），取自來源 session 的最後回覆，不是另外呼叫模型產生的                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 任務自動執行（GM 2026-11-06）                                  | 使用者在任務板打開團隊的「任務自動執行」（`teams.task_auto`，預設關，開關寫 audit `team.task_auto`；全隊暫停／停止會關掉），之後移到進行中／待審查的任務                             | `packages/hub/src/tasks.ts` 的 `TaskEngine`：開關關著什麼都不送；同一條 `SafeDelivery` 佇列送出。內容是固定格式的一行：`[Task #n]` 任務標題＋團隊目標＋「完成時回覆 `[完成 #n]`」、`[Review #n]` 任務標題＋負責人回覆裡的一句＋檔案路徑＋分支、或審查退回原因的一句（`taskPrompt`／`reviewPrompt`／`rejectPrompt`）。下一步只由回覆裡的固定標記（純子字串）決定，不呼叫模型                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 額度恢復後自動接續（GM 2026-11-06）                            | owner 在設定「Session 與額度」打開 `Settings.autoContinue`（預設關，標 ◈ 耗額度；改設定寫 audit `settings.update`），之後因額度停下、而且限流訊息讀得出重置時間的 session            | `packages/hub/src/autoContinue.ts` 的 `AutoContinueEngine`：設定關著不排也不送；重置時間＋60 秒後排進同一條 `SafeDelivery` 佇列。內容是**固定的一行** `AUTO_CONTINUE_PROMPT`（`packages/protocol/src/models.ts`：`[Auto] The usage limit has reset. Continue where you left off.`），不帶任何對話內容。同一次限流只送一次；使用者在這之前打任何字、session 自己動起來、設定關掉就取消；讀不出重置時間就不送。排定與結果寫 audit `session.auto_continue`，送字照舊寫 `terminal.input`（user 為 null）                                                                                                                                                                                                                                                                                                                                                   |
| session 派工（GM 2026-11-06）                                  | owner 設定「允許 session 派工（MCP 工具）」（`Settings.dispatch`，預設開，標 ◈；關掉後新開的 session 不掛工具）；之後由 session 裡的 Claude 自己決定呼叫 `spawn_member`／`send_task` | `packages/hub/src/dispatch.ts` 的 `DispatchEngine`。`spawn_member` 走 `hub.createSession`（第一個指令＝`[From <呼叫者>] <Claude 寫的工作>`，一行、清控制字元、4000 字截斷，daemon 照一般 firstPrompt 送）；`send_task` 同樣一行，排進同一條 `SafeDelivery`。成員做完那一回合（`Stop`）時，把**固定格式**的 `[Result from <成員>] Summary: <最後回覆的一句> \| Detected file edits: … \| Branch: …`（`reportParts`，和交接同一套）送回呼叫者，一份工作只送一次；結果不算新工作，不會再觸發任何自動送字。上限：團隊總人數（設定 `autoStaff.teamLimit`，預設 12，2026-11-10 取代「每個呼叫者同時 4 個」）、同團隊 10 分鐘最多新增 4 位、權限不比它寬、不能 bypassPermissions、成員不能再開成員、10 分鐘最多 20 則工作與 10 則結果。內容都是 session 裡的模型自己寫的（使用者叫它派工），中控台只轉送、不產生文字、不呼叫模型；每一步寫 audit `dispatch.*` |
| 帶入進度卡（P3 項目一，2026-11-08）                            | 使用者在進度卡上按「帶入進度卡 ▾」、選一個 session                                                                                                                                   | `packages/hub/src/progress.ts` 的 `deliver`：內容是卡片欄位組成的**一行** `[Progress card: <團隊名>] Status: … \| Next: … \| Blockers: … \| GM notes: …`（`protocol/src/progress.ts` 的 `progressLine`：空欄位略過、清控制字元、4000 字截斷），欄位是 GM 打的字或 session 裡的 Claude 用 `update_progress` 寫的字，中控台不產生文字。走團隊群發同一條 `SafeDelivery`（`DeliveryItem.manual`：只在對象等輸入時送、忙就排隊、全部暫停不擋），audit `progress.deliver`，送字照舊寫 `terminal.input`                                                                                                                                                                                                                                                                                                                                                       |
| 請隊長更新 ◈（P3 項目一，2026-11-08）                          | 使用者在團隊進度卡上按「請隊長更新」（標 ◈ 耗額度）                                                                                                                                  | `progress.ts` 的 `askUpdate`：**固定的一行** `PROGRESS_ASK_UPDATE_PROMPT`（`[Board] Please update the team progress card with update_progress (status, next, blockers).`）送給隊長，同一條 `SafeDelivery manual`，audit `progress.ask_update`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 交叉審查結果摘要（Codex 第二輪，2026-11-12）                   | 隊長自己呼叫 `request_review`（理由必填、每隊每小時上限）；兩邊做完送回一行固定格式的摘要 `[Review from Agent Board] …`（SafeDelivery，只送一次）                                    |
| 加開申請結果通知與同意後開成員（GM 2026-11-13，CONTRACTS §23） | 隊長自己呼叫 `spawn_member` 碰到人數或 10 分鐘新增上限 → hub 記一件申請（不送字）；GM 在收件匣按「同意並開成員」或「拒絕」，或 30 分鐘沒處理失效                                     | `packages/hub/src/staffRequests.ts` 的 `StaffRequestEngine`：結果通知排進同一條 `SafeDelivery`（key `staff-request:<id>`，只在隊長等輸入時送、全部暫停時排隊），內容是**固定英文的一行**，開頭固定 `[Agent Board]`，只帶成員名稱、角色、上限種類與失敗代碼，不帶 Claude 寫的 prompt 或理由；每件只送一次，寫 audit `staff_request.*` 與 `terminal.input`。同意後開成員走 `DispatchEngine.spawnApproved` → 原本的 `spawn` → `hub.createSession`（第一個指令是隊長申請時寫的 `[From <隊長>] <prompt>`，同「session 派工」一列），觸發者是 GM 按鈕（REST `POST /api/staff-requests/:id/approve`，owner）。推播只有固定文字（隊長名稱＋上限種類）。沒有新的送字寫法（`check:no-llm` 的清單不變），不呼叫模型                                                                                                                                               |
| 終端機訊號                                                     | 使用者按 Esc／Ctrl+C／停止                                                                                                                                                           | `daemon.ts:335-339`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

全部 `type: 'terminal.input'` 的產生點只有 `hubBackend.ts:282-284`、`controller.ts:169`（網頁，
使用者動作）與 `hub.ts` 的 `sendInput`（只給共用的送字佇列 `delivery.ts` 用，也就是交接規則、任務自動執行、額度恢復後自動接續、session 派工、團隊群發、交叉審查結果摘要、加開申請結果通知（2026-11-13），以及進度卡的「帶入進度卡」「請隊長更新」）。

**傳檔案（2026-12-06，CONTRACTS §29）的「讀取不再詢問」不送字。** daemon 收到 Claude 的 `PermissionRequest`，只有工具是 `Read`、而且檔案（換成真實路徑後）直接放在這個 session 自己的上傳資料夾裡時，回 hook 的 `decision: allow`（`daemon.ts` 的 `handleHook`、`uploads.ts` 的 `isUploadedFile`）。這是權限決定，不是 `additionalContext`、不往對話塞字、不觸發新回合；其他工具與其他路徑照原本的審批流程。

**進度卡（P3 項目一，2026-11-08）不會自己送字。** MCP 工具 `get_progress`／`update_progress` 走派工同一條路（claude → `agent-board-mcp` → daemon socket（密鑰）→ hub `ProgressEngine`），只讀寫 hub 資料庫裡的卡片；寫入不算交接、不算任務完成、不排進 `SafeDelivery`，不觸發任何送字。不用 hook `additionalContext`、不寫檔案進專案資料夾、session 開好後也不自動送卡片內容（`docs/p3-spec.md` §1.3）。設定 `Settings.memory`（預設開）只決定 daemon 掛不掛這兩個工具；卡片的「自動事實」由 hub 從既有資料算，不呼叫模型。

**全域搜尋（P3 項目三）不送任何字。** 快速層（③a）只讀 hub 自己的 SQLite。深層（③b，2026-11-09，`docs/p3-spec.md` §3.6、CONTRACTS §16）只有使用者按 Enter（或「也搜對話與終端機」鈕）時才跑：
瀏覽器送 `search.deep` → hub（`packages/hub/src/deepSearch.ts`）在**既有的** daemon WebSocket 上送 `search.request`／`search.cancel`（不是新的連線）→
daemon（`packages/daemon/src/deepSearch.ts`）只做兩件本機的讀取：用 `fs.open`（唯讀、`O_NOFOLLOW`）逐塊讀 `<CLAUDE_CONFIG_DIR>/projects/*/<claudeSessionId>.jsonl`（找檔用 `sessionFiles.ts` 的 `indexTranscripts`，規則同 `findTranscriptFiles`；解析沿用 `transcript.ts` 的 `parseLine`／`countEntries`；CLAUDE_CONFIG_DIR 只認這台開過 session 的），
以及讀記憶體裡 headless xterm 的畫面（`ManagedSession.screenLines`，只讀 buffer，不寫 PTY）。比對是 protocol 的子字串規則（`parseSearchTerms`／`makeSnippet`），不是語意搜尋、不呼叫模型；
結果只回 ≤ 160 字的片段（`search.result`／`search.done`），hub 只轉送給發起的那條瀏覽器連線、不存、不建索引（守 CONTRACTS §2），每次搜尋寫一筆 audit `search.deep`。
daemon 端不開行程、不對外連線、不送 `terminal.input`；有讀檔總量（1GB）、時間（15 秒）、筆數上限與取消，hub 送來的上限 daemon 會再收斂到自己的天花板以內。

全部暫停（P2 項目三，`hub.ts` 的 `pauseBoard`）的「立刻中斷」由 hub 對每個 RUN session 送
`terminal.signal escape`（只有 Esc，不送任何文字；使用者按下按鈕才送，帶 `onlyIfStatus: 'running'` 讓 daemon 再確認）。
暫停本身只會讓 `SafeDelivery` 少送，不會多送（按暫停時已打進輸入框、等 Enter 的那一則照樣按完 Enter，字是暫停前就送出的）；
「全部繼續」只放出原本就排著的，不另外產生文字。daemon 對帶 `onlyIfStatus` 的 signal 只回報結果（`terminal.signalResult`），不送字。

**daemon 不會自己送 prompt。** daemon 只在收到 hub 的 `terminal.input`／`terminal.signal` 時寫
PTY，以及送使用者給的第一個指令。daemon 會自己做的事：重啟時用 `--resume` 接回原本的 session
（`daemon.ts:473`，不送任何字）；hub 也會在有名額時自動開始排隊中的 session（`hub.ts:783-790`），
送的是使用者建立時填的第一個指令。這兩者都只是開 `claude`，`claude` 啟動時自己會連什麼由
Claude Code 決定，不在中控台範圍。

## 什麼會打破這個保證

以下任何一項出現，就要重新審查並更新本文件與 `scripts/check-no-llm.mjs` 的 `CALL_SITES`：

- 加入任何 LLM SDK 或直接打 LLM API（例如用模型產生交接摘要、拆解任務、偵測狀態）。
- daemon 在 `review.ts`（交叉審查）以外用 `claude -p`／`--print`、`--input-format stream-json` 等非互動模式，或在背景開
  `claude` 做事；交叉審查改成由排程、規則、任務自動執行、交接或任何自動流程觸發（目前只有 GM 按確認與隊長的
  `request_review`），拿掉隊長的理由必填或頻率上限，或審查參數不再唯讀。
- daemon 在交叉審查以外用 `codex exec`、`codex review`、`codex app-server` 驅動 Codex，或在背景開 `codex` 做事；
  Codex 的 hook 改用 `prompt`／`agent` 型別、輸出 `additionalContext`，或 Stop hook 回 `decision: block`（會自動送新 prompt）。
- hub 或 daemon 在使用者沒有動作、也沒有啟用規則的情況下送字進 PTY（例如自動回答對話框、
  自動 `/clear`、自動 `/compact`、定時「繼續」）。額度恢復後自動接續是唯一的「繼續」，
  只在使用者打開設定時、知道重置時間時送一次固定的一行。
- 額度恢復後自動接續預設開啟、設定關著也送、讀不出重置時間時用猜的，或內容改成帶對話。
- 派工工具在設定關著時仍然掛上或仍然能開成員、成員上限或權限上限被拿掉、結果改成帶完整對話，或結果送進呼叫者後又自動觸發新的工作。
- 團隊模式的守則改成含變數內容（使用者或網頁送來的字、session 名稱、prompt）、由模型產生，或改成在 session 開好後送進 PTY／對話中途送；
  hub／daemon 收文字而不是布林。
- 隊長守則改成用 hook `additionalContext` 注入、session 開好後自動送進對話，或 hub 在收到任務／卡住時自動替隊長呼叫 `spawn_member`（目前只有 Claude 自己呼叫工具才會新增或封存成員）；團隊人數上限或「設定關掉＝不能新增也不能封存」被拿掉。
- daemon 給 claude 加 `--strict-mcp-config`、把 `--allowedTools`（或 Codex 的 `enabled_tools`／`default_tools_approval_mode`）放寬到 agent-board 工具（派工 6 個＋進度卡 2 個）以外，或 MCP server 改成連 daemon 以外的地方。
- 進度卡寫入改成會觸發送字（例如每回合結束自動提醒更新、寫入後自動帶入），或改用 hook `additionalContext`／寫檔案進專案資料夾把卡片塞進對話，或「帶入進度卡」「請隊長更新」改成沒有使用者按就送。
- 傳檔案改成上傳完自動按 Enter、自動帶一句提示，或 daemon／hub 自己把路徑送進 PTY；讀上傳檔自動放行擴大到 `Read` 以外的工具或上傳資料夾以外的路徑。
- 交接規則預設啟用，或內容改成帶完整對話。
- 全域搜尋改成用模型做語意搜尋或摘要、把對話紀錄或終端機內容存進 hub 或建索引、daemon 搜尋時開行程（例如叫 `claude` 或 `rg`）或往 PTY 送字，或改成打字時就自動對各台 daemon 搜（目前只有按 Enter 才搜）。
- 套用團隊 Preset 時在全部暫停中仍隨建立送出隊長第一個指令，或第一個指令前的進度卡那一行改成由模型產生。
- 任務自動執行預設開啟、開關關著也送，或任務提示改成帶完整對話。
- hook 改用 `type: 'prompt'`／`type: 'agent'`，或回傳 `additionalContext` 往對話塞字。
- 給 `claude` 的環境加上 `ANTHROPIC_API_KEY`、`ANTHROPIC_BASE_URL` 等，讓模型流量經過中控台。
- 網頁 CSP 放寬 `connect-src`，或加入連外的分析、遙測。
- 新增的第三方套件含 LLM 用戶端（`check:no-llm` 會掃到網址；SDK 被打包時也會掃到）。

## 限制

- 靜態審查：找的是寫法與網址特徵。用字串拼出來的網址、或執行期從設定檔讀進來的網址，掃描抓不到；
  這要靠 `CALL_SITES` 清單（任何新的 `fetch`／WebSocket／行程都會被擋下來審查）。
- 第三方套件只掃 `.js/.cjs/.mjs/.json`；原生模組（`.node`）沒掃，三個原生模組
  （`node-pty`、`better-sqlite3`、`argon2`）的用途與 LLM 無關。
- `claude`、`codex` CLI 本身的行為不在範圍內（例如 Codex 的 `--approve-for-me` 會用 Codex 自己的審查模型，daemon 沒有用）。
- 本次沒有實際監聽網路流量（未驗證）。
