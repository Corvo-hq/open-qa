# 雲端憑證 adapter

本次交付 resolver 與 metadata CRUD，未部署雲端服務。使用範圍與後續接線見 [手冊](manual.md#雲端模型憑證介面)。

## 組裝與信任來源

`@corvo/qa/credentials` 匯出 `SecretManagerCredentialResolver`、`SecretManagerReader`、`CloudRunIdentity` 與 `CloudCredentialOptions`；`@corvo/qa/postgres` 匯出 `PgCredentialStore` 與參照型別。resolver 接收：

- `identity: { trigger, createdBy, requestedBy, modelAccess? }`：trigger 可為 `deployment`、`schedule`、`pr-label` 或 `developer`，modelAccess 可為 `personal` 或 `team`。
- `credentials`：`get(userId, runtime)` 取得 metadata；正式組裝用 `PgCredentialStore`。
- `secrets`：`SecretManagerReader.access(ref)` 回傳已解碼的 UTF-8 secret，client 的 IAM／網路組裝留給 server 工作。
- `secretProject` 與 `team: { secretRef, baseUrl }`：固定的 GCP project、LiteLLM 團隊 key 參照與 HTTPS API 路由。
- `redactor`：與 `createEngine({ redactor, credentials: resolver, ... })` 及 `scanRunArtifacts` 共用的記憶體內 `SecretRedactor`。

worker 必須從已保存的 run 取得 trigger／createdBy，從經認證的主體取得 requestedBy；開發者 run 的兩個 ID 必須相同。每個 run 各建一個 resolver，不把 flow 的 actor 名稱、client 自選 owner 或 secretRef 當成可信身分。自動來源忽略 `personal` 選項，永遠使用團隊 key。actor 不可用 `request.access.env` 覆寫已選憑證。resolver 不讀主機登入檔或環境變數。

resolver 的身分與參照 schema 位於不依賴 PostgreSQL 的模組；單獨匯入 `@corvo/qa/credentials` 不會載入 `pg` 或 Drizzle。

## 格式與 runtime

每人每個 runtime 一個 secret：`projects/<secretProject>/secrets/qa-user-<userId>-<runtime>/versions/<version>`，version 可為 `latest` 或正整數。不同 QA 安全邊界須使用獨立 GCP project 隔離 secret 名稱。個人 secret 的 JSON 範例只用假資料：

```json
{ "kind": "claude", "token": "sk-ant-oat01-fake-example-only-never-valid" }
```

| kind            | runtime             | 回傳 env                  |
| --------------- | ------------------- | ------------------------- |
| `claude`        | `claude-code`       | `CLAUDE_CODE_OAUTH_TOKEN` |
| `anthropic-key` | `claude-code`、`pi` | `ANTHROPIC_API_KEY`       |
| `openai-key`    | `pi`                | `OPENAI_API_KEY`          |

此表是 resolver 能力；公開 `auth connect`／server API 目前只開放 Claude Code 的 `claude` 及 Pi 的兩種 API key。API 額外檢查至少 32 字元、kind 對應前綴與有效的未來到期時間，錯誤回 400；不會向 provider 探測 token。Pi 介面只接受 API key，不接受 Claude 訂閱 token；Pi runtime 本身仍待交付。本機 CLI 的訂閱登入規則不變。雲端 Codex 目前一律拒絕，沒有 ChatGPT 訂閱或 Codex API key 模式。

團隊 secret 是原始 LiteLLM key，端點必須為不含帳密、query 或 fragment 的 HTTPS URL。Claude Code 使用 `ANTHROPIC_AUTH_TOKEN`／`ANTHROPIC_BASE_URL`，Pi 介面使用 `OPENAI_API_KEY`／`OPENAI_BASE_URL`；baseUrl 須搭配該 runtime 的 LiteLLM API 路由。不同 runtime 需要不同路由時分別組裝 resolver。這份介面不建立 LiteLLM team 或預算；server 必須配置屬於 `qa` team 的 key，待 orch 驗證實際費用歸屬。

token 必須是 1–65,536 個可列印 ASCII 字元（`!` 到 `~`），不接受空白、換行或其他控制字元。resolver 不會自動 trim：團隊原始 key 若由 `echo` 寫入而帶結尾換行，或個人 JSON 的 `token` 值帶換行，都會拒絕。寫入端須先移除複製時附帶的結尾換行，或以不附加換行的方式寫入（例如 `printf '%s'`）；個人 JSON 文件本身結尾的空白可由 JSON parser 正常處理，限制針對解析後的 token 值。

## Metadata 與遮罩

`PgCredentialStore(db, projectId, secretProject)` 的 `get/list/put/remove` 只操作 userId、runtime、secretRef 與 expiresAt，拒收 token 或其他額外欄位。底層沿用 `credentials.provider` 作 runtime key；重新連結同一 runtime 會取代原連結。到期時間為 epoch 毫秒，`null` 代表來源未提供期限。`0004_credential_expiry` 新增 nullable 欄位，沿用既有 migration 流程且不改舊欄位。API 必須從認證身分決定 CRUD 的 userId，不將 repository 直接暴露給 client。

讀取 PostgreSQL 的到期時間時向下取整為毫秒，容許其他寫入端提供微秒精度且不延後到期。期限須由連結流程提供；resolver 不解析 token 的期限、不 refresh，也無法在模型請求前發現供應商提前撤銷 token。

resolver 每次重讀連結，不快取 token；刪除連結後下一次解析會拒絕，已執行中的 session 不會自動中止。底層 `remove` 只刪 DB 連結；已提供的 `auth revoke <runtime>`／[`DELETE /credentials/:id`](server-api.md#api-contract) 會先解除連結再撤銷 Secret Manager secret。後端撤銷失敗會回 503，但連結已不存在，需部署者重試後端撤銷。重新連結時 `addVersion` 必須停用全部舊版 secret，才能回傳新版本參照。

解析出的秘密在回傳前登錄至 worker 該次執行共用的 redactor，包括舊連結中的短 token；API 不把使用者連線輸入加入伺服器共用 redactor，避免改寫其他人的回應。runtime env、stage `addRedactions` 與最終 artifact scan 須沿用既有流程。不保存 token、resolved env、secret payload 或 redactor values，不轉傳 backend 錯誤本文或 cause。metadata、run log 與安全錯誤均不應含秘密。資料庫故障、缺少連結與過期均不退回團隊額度。

短 token 與格式錯誤 payload 中可辨識的 token 候選值也會登錄，可能誤遮一般文字或造成 `secret-leak`。目前 engine 會登錄回傳 env 的所有值，包含團隊 base URL；該網址出現在 artifact 時也會阻擋分享。這個 redactor 必須限於 worker 的該次 run。

## 只用假資料驗證

```bash
pnpm --filter @corvo/qa test --maxWorkers=2 src/adapters/secret-manager-credential-resolver.test.ts src/db/credentials.test.ts src/artifact-scan.test.ts
pnpm --filter @corvo/qa test:postgres
```

第一條驗證選擇／拒絕規則、metadata 邊界與新秘密的 artifact 掃描。第二條在隔離 Docker PostgreSQL 驗證 migration、更新、刪除與 project／user／runtime 隔離；Docker 不可用時明確跳過。真 E2B 與 LiteLLM 驗收由 orch 在雲端接線完成後實跑。
