# QA testbed

這是獨立於 被測產品 的本地假網站。所有 HTML、CSS、JavaScript 和資料都來自 loopback Node server，沒有外部資源、模型或帳號需求。狀態只保存在該 server 的記憶體；每次啟動重新建立。

```bash
pnpm --filter @corvo/qa testbed
pnpm --filter @corvo/qa testbed --port 4317
```

預設監聽 `127.0.0.1`、隨機空埠，stdout 印出網址。Ctrl+C 停止。

## 情境與工具覆蓋

| 頁面            | 情境                                                              | 目前的 stage 測試                                                                                                                                         |
| --------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `form.html`     | 表單、登入回饋、cookie + localStorage session                     | `web_fill`、`web_press`、`web_select`、`web_click`、`web_wait_for`；storageState 載入、複製與隔離；stage actor token 以假密碼填入後，確認 action log 遮罩 |
| `moving.html`   | 以另一個按鈕確定性移動目標                                        | 同一 snapshot ref 移動前後都能點擊；action target 座標確實不同                                                                                            |
| `loading.html`  | 按下後延遲 300ms 載入；捲到頁尾新增一批，共三批                   | `web_wait_for`、`web_scroll`；實際移動、目標可見，以及無移動時 `pixel_fallback_required`                                                                  |
| `shared.html`   | A 刪除記憶體中的 item；B 保留舊畫面直到 Refresh                   | `web_open_window`、多 view、actor 隔離、關閉其中一個 view                                                                                                 |
| `canvas.html`   | 畫在 canvas 的按鈕與長條圖，按鈕區域 `(40,40)`–`(220,100)` CSS px | 目前確認頁面可觀察，無效語意 ref 明確失敗；像素層案例由 [1004](../../../ARCHITECTURE.md) 補上                                     |
| `errors.html`   | 同源圖片固定 404；按鈕觸發固定 console error                      | 目前以文字等待確認 fixture 已觸發；images_loaded / no_console_errors 由 [1005](../../../ARCHITECTURE.md) 補上                     |
| `dialogs.html`  | 檔案下載、瀏覽器通知權限                                          | page 導覽至下載明確回 `web_action_failed`；headless 權限請求回拒絕；control API 拒絕 `desktop` view，不宣稱 page tool 能操作 OS 對話框                    |
| `/redirect-out` | 同源 302 轉往同埠的 `localhost`（與 `127.0.0.1` 不同 origin）     | `web_goto`、`web_open_window` 與 `POST /views` 拒絕白名單外網址；302 外部目的地沒有收到請求                                                               |
| `popup.html`    | `window.open` 開同源／白名單外的未受管理視窗                      | 頁面確認 popup 已關閉、`view_list` 仍只有原 view，兩個 popup 目的地均零請求                                                                               |

Redirect 被攔截後，Chromium 顯示本地 `chrome-error://chromewebdata/`，不保留原頁；測試確認外部目的地零請求，且同一 view 可再導覽回同源頁面。

`shared.html` 另以 `target: prod` 驗證唯讀政策：按 Delete 顯示請求遭阻擋，server 未收到 DELETE 且 item 仍存在。`GET /api/hits` 回傳此 server 收到的 method、path、host，查詢本身不列入記錄；所有計數與 item 一樣，每個實例獨立。

表單的遮罩案例只驗證 **stage token 遮罩**；`{{secrets.*}}` 的解析與遮罩由 `packages/qa-stage/src/tool-gateway.test.ts` 負責，目前 stage CLI 不接收該 secrets 輸入。

共用觀察工具 `view_list`、`view_snapshot`、`view_text`、`view_screenshot`，以及 `web_goto`、`web_back`、`web_reload` 都有案例。`step_done`、`step_blocked` 透過真實 MCP 驗證 standalone stage 沒有 conductor step 時回 `no_active_step`；成功的 step lifecycle 由 conductor 測試負責。

使用現有 engine `controlSchemas` / `toolResultSchema` / `runEventSchema`，不新增協定或直接 import stage 實作。測試從套件 export 定位 stage CLI，經既有 `stage-supervisor.mjs` 啟動；僅以 HTTP/MCP 通訊。每個整合案例自動啟停 testbed 和 stage，使用不同空埠與暫存目錄。Supervisor 以 IPC 斷線偵測測試父程序死亡（含 SIGKILL），清除 stage 整個 process group、瀏覽器及暫存檔；`lifecycle.test.ts` 有實測。啟動失敗或逾時時，錯誤訊息附最後約 4KB stderr 並遮罩 conductor / actor tokens。

## 量測章節刻度

`chapter-clock.ts` 跑一個合成 run：兩個 actor 各用自己的瀏覽器 context，每個步驟一開始就讓頁面變化，再列出 Studio 的章節刻度和錄影畫面相差幾毫秒。`remote` 會讓 stage 晚啟動，並在連線上加固定延遲（去程 30 ms、回程 20 ms）。任何一個步驟的換算誤差達到 100 ms 就會失敗。數字取決於真實時間，因此不列入測試；固定時序的版本在 `apps/qa-studio/src/chapter-clock.test.ts`。

```bash
cd apps/qa
pnpm exec tsx --tsconfig ../qa-studio/tsconfig.json testbed/chapter-clock.ts <新目錄> [local|remote] [步驟間隔秒數]
```

## 執行

先準備 Chromium（一次性安裝需要網路；測試執行本身不需外網）：

```bash
pnpm install --frozen-lockfile
pnpm --filter @corvo/qa-stage exec playwright install --with-deps chromium
pnpm --filter @corvo/qa test
# 只重跑 testbed
pnpm --filter @corvo/qa exec vitest run src/testbed testbed/server.test.ts
```

這些案例包含在一般 `test`，不需另起 被測產品、DB、agent CLI 或模型。CI 已在所有測試前安裝 Chromium。每晚獨立 batch 排程由 [1044](../../../ARCHITECTURE.md) 負責。

## 加新情境

1. 在這裡新增靜態 HTML，並在 `server.ts` 的 `files` allowlist 與 `index.html` 加連結。共用互動放 `app.js`，資源只用 loopback；一般情境保持同源，白名單測試刻意使用同埠的 `localhost`。非同步狀態用可觀察的文字回饋，不在測試用固定 sleep 猜完成時間。
2. 狀態 API 放在 `startTestbed` 的 closure，讓不同測試的 server 不共用狀態；不要引入 被測產品 API、真帳號或外部服務。
3. 在 `src/testbed/stage.test.ts` 透過 `open`、`data`、`ref`、`click` 新增案例；ref 必須從真實 AI snapshot 取得。操作後驗證畫面結果，必要時檢查 action event 與 screenshot，避免只驗 `ok`。
4. 新 surface tool 加入 `src/testbed/stage.ts` 的 `tools` allowlist，並補至少一個真實工具呼叫與結果斷言。跨 view 測試指定 view ID，測試資料不得含真憑證。
5. [1004](../../../ARCHITECTURE.md) 加 canvas 像素點擊、移動按鈕的座標變更；[1005](../../../ARCHITECTURE.md) 加圖片／console 和 `within` 超時；[1006](../../../ARCHITECTURE.md) 加 rrweb 記錄、資源與操作事件對時。錄製只用 rrweb，不加 Playwright trace 或 MP4（ADR 0008）。
