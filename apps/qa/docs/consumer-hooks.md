# Consumer hooks 與遷移

Framework 提供 hook 生命週期與注入點；產品登入、帳號規則、API 呼叫由 consumer 擁有。公開入口是 `@corvo/qa/hooks`，包含 `defineHook`、`HookInput`、`HookContext`、`HookResult`、`HookRegistry`、`HookRegistryFactory`、`HookServices`、`FileHookRunner` 和 session cache。完整可執行範例在 [`examples/consumer`](../examples/consumer/README.md)。

## 檔案 hook

`workspace.ready` 對應 `<root>/hooks/workspace.ts` 的 `ready` 具名匯出。使用 `defineHook(async context => ({ fixtureId: "example" }))`，回傳的 JSON 物件合併到本次 attempt 的 vars。context 保留 run marker、actor／flow leases、stageViews、params、vars、stage、signal 與 browser.signIn。完整 lease 僅供受信任的本機 hook；不可將憑證放入 vars。

這類 hook 在子程序執行，預設只繼承 PATH；額外變數須由 `FileHookRunner({ env })` 明確傳入。stdout、stderr 和原始錯誤不寫入 run，取消會等待 host 操作完成並終止 worker 程序群組。期限、取消、teardown 與 cleanupErrors 行為見 [manual](manual.md#typescript-hooks)。

## 明確註冊 host hooks

需要保留 session 或產品服務在 host 的 consumer，可提供 `<root>/hooks/registry.json`：

```json
{
  "module": "./registry.ts",
  "exportName": "createRegistry",
  "hooks": ["fixture.seed"],
  "publicEnv": ["QA_FIXTURE_USERNAME"]
}
```

```ts
import { HookRegistry, type HookRegistryFactory } from "@corvo/qa/hooks";

export const createRegistry: HookRegistryFactory = ({ env }) =>
  new HookRegistry().register("fixture.seed", async (_call, context, signal) => {
    signal?.throwIfAborted();
    // 自行呼叫測試 API，env 僅供 host 使用，不可回傳到 vars。
    return { vars: { fixtureId: `fixture-${context.runId}` } };
  });
```

`validate`／`lint`／draft 只讀 manifest 與檔案的 export 宣告。執行時才載入 factory；實際註冊名稱必須與 manifest 完全一致，重複名稱、未知 hook、越界模組與缺少 export 都會失敗。manifest module 與 hooks 目錄不得透過 symlink 越出 root。註冊名稱優先於同名檔案匯出，manifest 內不得重複。

也可由 embedding 程式直接傳入 `new FileHookRunner({ root, registry })`，不需 manifest。`createEngine` 仍接受既有 `hooks` port；CLI 則依 root 自動讀取 manifest。`origin: "server"` 預設不讀 root manifest（包含公開 env 清單）；worker 的 `prepare` 必須明確注入 `hooks`，或在確認 root 可信後設定 `allowConsumerHooks: true`。注入 hooks 時可另傳 `consumerPublicEnv` 給 engine。雲端 worker 不可對不受信任的 revision 啟用 manifest。每個 runner 建立一次 registry。factory 是受信任 host 程式，應保持無副作用；hook 必須配合 signal 取消，不能同步阻塞。runner 會將非同步 host hook 與 signal 競賽，即使 hook 不理會取消，逾時／取消仍會回報；晚到的拒絕會被接住。這無法中止背景副作用或同步死迴圈，hook 仍須配合 signal 清理。

初始化失敗預設只回固定訊息。作者可在受信任的本機 shell 明確設定 `OPEN_QA_DEBUG=1`（例如 `OPEN_QA_DEBUG=1 pnpm qa doctor`），才會把 import／factory 的原始錯誤印到 stderr；它不從 inventory 讀取。原文可能含私密資料，不可在共用 server 啟用或收進 artifacts。doctor 將 registry 列為獨立檢查，與帳號池分開回報。

可選的 `HookServices`：

| 服務                                      | 用途與邊界                                                                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `signIn(context, actor, account, signal)` | 回傳以 stage view ID 為鍵的 storageState；worker 的 `browser.signIn` 只收到完成通知。驗證 actor、lease 與 phase 是 consumer 的責任。 |
| `lease(context, actor)`                   | 補充 worker 的 lease 捷徑；不要回傳 session。                                                                                        |
| `setup(env)`                              | 把 consumer inventory 轉成 `QA_RESOURCES`／`QA_RESOURCE_POOLS` 等設定；framework 仍驗證 pools 並以 0600 寫入，不覆寫已有檔案。       |
| `doctor(target)`                          | 回傳不含憑證的產品診斷提示，不應觸發登入或修改外部資料。                                                                             |
| `publicError(error)`                      | 只映射固定、可公開的已知錯誤；未知錯誤回 undefined，framework 隱藏原文。                                                             |

`hostEnv` 只傳給 factory，與 worker 的 `env` 分開。session storageState 經 conductor 送入 view 後才開始錄製，不進 agent brief、事件或 vars。失敗與取消仍執行 teardown；teardown 失敗會保留 cleanupErrors、判定 error 並停止 retry。

## 被測產品 遷移

被測產品 的六個 hook 名稱保持不變，由 `.qa/hooks/registry.ts` 註冊。登入、Telegram binding、webhook 與相關測試移到 `.qa/lib/`；inventory、OTP 與內部 proxy 工具移到 `.qa/scripts/accounts/`。framework 的 engine、setup、doctor、runner 不再 import 這些實作，由 被測產品 manifest 的靜態 `publicEnv` 宣告四個既有公開環境鍵，與 framework 清單合併；讀清單不執行 factory。

既有直接建構 `FileHookRunner({ auth, fetch, telegramEnv })` 的程式，改在 consumer 呼叫 `create被測產品Registry({ auth, fetch, env })`，將結果傳給 `FileHookRunner({ root, registry })`。CLI 的 被測產品 suite 不需修改，隨 repo 的 manifest 載入相同服務。自訂產品則提供自己的 registry；不提供 registry 時仍可使用檔案 hooks，但沒有隱含登入器。

新 wire schema 使用 `web`、`app-user`／`appUser` 與 `product-bug`；framework 不讀取產品舊名；須先由 consumer 完成一次性轉換。公開 npm 打包另行處理。`.qa/tsconfig.json` 只為 repo 的 JIT packages 提供解析路徑；一般已安裝套件的 consumer 不需要這些 monorepo 路徑。
