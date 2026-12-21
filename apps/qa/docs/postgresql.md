# QA PostgreSQL

> Framework reads neutral names only. Convert old consumer data before upgrading; see the [cutover contract](open-qa-compatibility.md).

QA metadata 使用自己的 PostgreSQL database、`qa` schema 與 `qa_migrations` migration ledger，完全不使用產品的 `@corvo/db`。`FileRunStore`／`FixedLeasePool` 與 `pnpm qa run` 繼續直接使用本機檔案，不需要啟動 PostgreSQL；這份交付提供可由 server 組裝的 adapter，run 事件／報告仍不自動切換到資料庫。設定 process `QA_DATABASE_URL` 後，本機 run 會將隔離計數與 repeat 摘要寫入 QA PostgreSQL；`quarantine list|release` 也使用此資料庫，見 [flow 隔離](flow-quarantine.md)。

## 本機啟動與 migration

需要 Docker Engine 與 Compose plugin。從 repo 根目錄依序執行：

```bash
pnpm install --frozen-lockfile
pnpm --filter @corvo/qa db:up
export QA_DATABASE_URL='postgresql://qa:qa-local-only@127.0.0.1:55437/open_qa'
pnpm --filter @corvo/qa db:migrate
```

成功時顯示 `QA PostgreSQL migrations applied`，重跑不會重建資料。Compose 僅開放 loopback，範例帳密只供本機測試；資料保留在 `qa-postgres` Docker volume。port 衝突時，在 `db:up` 前設定 `QA_POSTGRES_PORT`，連線 URL 也要改成相同 port。`pnpm --filter @corvo/qa db:down` 停止容器並保留 volume。

`db:generate` 從 `src/db/schema.ts` 產生 SQL 與 snapshot，不需要連線字串。新的 migration 只新增相容欄位／表，提交 SQL、`meta/_journal.json` 與 snapshot；不要修改已套用的 SQL。同步 main 後，以 main 最新 snapshot 重新產生尚未合併的 migration；保留已合併的 SQL／snapshot／journal entries 原樣。journal 的 `when` 必須嚴格遞增並晚於 main 最新項，否則 Drizzle 會略過待套用的 SQL。目前依序為 `0003_step_replay_cache`、`0004_credential_expiry`、`0005_server_api`、`0006_submission_created`；0006 先加有 default 的欄位，再回填既有 response 時間並建立排序索引。

`0012_result_notification_flows` 為新 flow 通知新增逐 flow 收據，外鍵連到 0010 的 batch/channel 收據；完成、被取代、退避與放棄各自持久化。0012 只加表與回填，不修改舊 migration；已完成舊收據回填各 flow，pending／abandoned 保留失敗預算與到期時間。舊版未保存的部分成功無法從 DB 還原。套用 0011／0012 前先停舊通知 worker，新舊版不可混跑；操作與子／父收據恢復見 [結果通知](result-notifications.md)。既有 runtime 的 default privileges 應讓新表取得 SELECT／INSERT／UPDATE；若曾只對具名舊表授權，需補新表權限再啟動。

`migrateQa` 使用獨立 session advisory lock，避免多個 worker 同時 migration。migration 連線停用 runtime 的 10 秒 statement timeout，完成後恢復原值；維護作業的總時間由呼叫端或部署 job 限制。runtime 用明確欄位寫入，新增欄位應有 default 或允許 null。`0002_bounded_cleanup` 新增 nullable `cleaned_at`，為既有 cleaned tombstone 補上一次重掃窗口，並重建符合查詢方向的 runs_recent 索引。

`0018_classification_registry` 保留既有分類與人工標籤，為新的標籤明細增加 nullable JSON 欄位，並以形狀與列內一致性檢查取代固定分類清單。部署時序、備份與回滾限制見 [失敗分類](classification.md#postgresql-upgrade-and-rollback)。

`0020_run_lease_wait` 為 `qa.runs` 新增 nullable `lease_wait` 與部分索引。run 等待共用資源時記錄需要的 actor、種類、數量、資源名稱與 step，不含任何資源內容；借到、失敗或 run 完成就清空。Studio 的 Resources 頁據此列出等待中的 run。使用 PostgreSQL 的環境要先套用 migration 再升級 CLI 與 worker，否則新版寫入 run 會失敗；本機檔案模式不受影響。尚未套用時，Studio 仍會顯示資源與花費，並註明讀不到共用池的等待狀態。

## 連線與權限

`QA_DATABASE_URL` 由執行者傳入，不會自動讀 `.env.qa` 或 `.qa/.env.local`。`QA_PROJECT_ID` 是 metadata scope，所有 repository 查詢及唯一鍵都包含它；它不是對不受信任 SQL 使用者的安全隔離。不同安全邊界使用不同 database／DB role，不把 pool 暴露給 agent。

非本機 host 預設使用 TLS 並驗證憑證與主機名稱，TLS 協商失敗不降級成明文；loopback／Unix socket 預設可用明文。`sslmode=require` 在此 adapter 視為 `verify-full`；不接受 `prefer`／`allow`／`no-verify`。測試網路若明確需要明文，可用 `?sslmode=disable` 或 `{ssl: false}` 關閉。雲端應保留驗證，必要時使用 `new QaDatabase(url, {max: 4, ssl: {rejectUnauthorized: true, ca}})` 傳入 provider CA；URL TLS 參數與 `ssl` options 只能擇一，避免 [node-postgres 的 URL 覆蓋行為](https://node-postgres.com/features/ssl)。預設每個 process 最多 4 connections、連線等候 5 秒、runtime statement 10 秒、idle transaction 15 秒；依 worker 數計算總連線預算。借出的交易與 migration 連線都有 error listener，斷線後丟棄連線並拒絕作業，不會因未處理的 error event 結束程序。

### Migration 與 runtime 角色

以下是假名稱，僅用於獨立 QA database。管理員先建立角色與 database，登入憑證另由秘密管理流程設定，不放進 SQL 或版本控制：

```sql
CREATE ROLE qa_migrator LOGIN;
CREATE ROLE qa_runtime LOGIN;
CREATE DATABASE open_qa OWNER qa_migrator;
REVOKE ALL ON DATABASE open_qa FROM PUBLIC;
GRANT CONNECT ON DATABASE open_qa TO qa_migrator, qa_runtime;
```

接到 `open_qa` 後由管理員執行 `REVOKE CREATE ON SCHEMA public FROM PUBLIC;`。以 `qa_migrator` 的 direct/session URL 跑 `db:migrate`，由它持有 `qa`、`qa_migrations` 和 migration 建立的物件；不要以 runtime role 執行 migration。然後以 `qa_migrator` 執行：

```sql
GRANT USAGE ON SCHEMA qa TO qa_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA qa TO qa_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA qa TO qa_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE qa_migrator IN SCHEMA qa
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO qa_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE qa_migrator IN SCHEMA qa
  GRANT USAGE, SELECT ON SEQUENCES TO qa_runtime;
REVOKE ALL ON SCHEMA qa_migrations FROM PUBLIC, qa_runtime;
REVOKE ALL ON ALL TABLES IN SCHEMA qa_migrations FROM PUBLIC, qa_runtime;
```

runtime 僅需 `qa` 的 DML，不授予 `CREATE`、`TRUNCATE`、角色管理、schema ownership 或 migration ledger 權限。default privileges 必須設定在實際建立物件的 migration role 上；既有物件仍需上述 GRANT。本機整合測試以這組 DML 權限執行 run/event/lease 操作，並確認 DDL 與 ledger 存取遭拒。

### Supabase 與 transaction pooler

依 [Supabase 連線指南](https://supabase.com/docs/guides/database/connecting-to-postgres)，持續執行的 QA worker 優先選 direct connection，IPv4-only 環境可選 session pooler。migration 需要固定 session（session advisory lock 與 timeout 恢復），必須用 direct/session，不能走 transaction 或 statement pooling。

RunStore／LeasePool runtime 使用顯式 `BEGIN`／`COMMIT` 及 transaction advisory lock，沒有 named prepared statements 或 `LISTEN`；這兩個 adapter 的 transaction pooler 仍是待驗證選項，statement pooling 不適用。qa-server 的個人憑證 API 則使用跨秘密後端操作的 session advisory lock，**必須使用 direct/session connection**，不能使用 transaction pooler。transaction pooler 不保留跨交易的 session `SET`，也可能不接受 `statement_timeout`／`idle_in_transaction_session_timeout` startup parameters。遇到 provider 不支援時，可在 server 組裝時傳 `{statement_timeout: false, idle_in_transaction_session_timeout: false}`，改由 provider 支援的 role/database defaults 或每次交易的 `SET LOCAL` 管理 timeout；此 adapter 尚未自動注入 `SET LOCAL`，不能假設關閉 startup parameters 後仍有原本 timeout。預設 CLI 不提供 pooler-specific 開關。

尚未建立任何雲端資源，也未連 Supabase。切換前須確認 CA、連線數預算及上述 timeout 是否生效，再以 provider 的 migration/runtime 角色分別驗證 migration、append、renew、quarantine 與 rollback；不得將本機測試視為 Supabase TLS／pooler 已驗收。雲端另須確認 `qa` schema 沒有加入 PostgREST 的 exposed schemas；若要對外暴露，需另設 RLS 與 API 授權邊界。不要使用產品 database URL。

## 匯入帳號池參照

依 [accounts.md](accounts.md#本機固定資源格式) 的穩定 resource ID 與種類建立參照 manifest；每份 Secret Manager version 的 JSON 需對應原本該資源的 `{fields}`。例如以下全部是假參照：

```json
[
  {
    "id": "qa-1",
    "kind": "app-user",
    "canonicalId": "qa-1",
    "secretRef": "projects/qa-example/secrets/qa-user-1/versions/latest"
  },
  {
    "id": "telegram-bot-1",
    "kind": "telegram-user",
    "canonicalId": "telegram-bot-1",
    "secretRef": "projects/qa-example/secrets/qa-bot-1/versions/latest"
  }
]
```

```bash
export QA_PROJECT_ID=local-qa
pnpm --filter @corvo/qa db:import-resources /path/to/resource-references.json
```

成功時顯示 `Imported 2 QA resource references`。`telegram-group`、`discord-channel`、`email-inbox` 沿用 accounts 文件的種類與名稱。manifest 只接受 `id`、`kind`、`canonicalId`、`secretRef`，不接受 token、email、cookie、密碼或原始 `QA_RESOURCE_POOLS`。腳本不讀取秘密值，也不建立／修改 Secret Manager。模型 credential 連結表只保留外部 `userId`、runtime（沿用 `provider` key）、`secretRef` 與 nullable 到期時間；CRUD 與規則見 [雲端憑證 adapter](cloud-credentials.md)。

同一底層資源的別名必須共用 `canonicalId`，包含跨種類的別名；具名與 typed 申請共用 canonical claim，不能同時借到。canonical identity 不隨憑證輪替改變，既有 ID 的 canonical identity 不可更改。不要以不同 canonical ID 重複匯入同一真實帳號。變更被借用／quarantine 資源的種類或參照會拒絕；整份 manifest 在同一交易套用，失敗全部 rollback。重送相同 manifest 可安全重跑。參照字串也應當作內部設定管理。

## Adapter 與查詢

server 可從 `@corvo/qa/postgres` 匯入 `QaDatabase`、`PgRunStore`、`DbLeasePool`、`PgQueries` 與 `EventObjects`。pool resolver 是注入的 `(secretRef, signal) => Promise<JsonObject>`，只在取得整份 lease 後解析，值只回傳給私有 conductor；DB 的 lease metadata 只存 actor／kind／resource ID。resolver 必須有自己的 timeout、處理 abort，並遮罩 provider 錯誤。執行結束務必 `await db.close()`。

`PgQueries` 以 project 為 scope，提供 run 讀取、flow／verdict 篩選、`startedAt DESC, id COLLATE "C" ASC` cursor 分頁、step attempts 與公開資源名稱。`StoredRun` 保持現有 file store 的 run／eventIndex／result 形狀。SQL 與 pg 型別不進入 engine、Studio DTO 或 UI。SQLite／libSQL 尚未支援；未來需獨立 adapter、schema、migration 及相同多 session 契約測試。

`batches`、`artifacts`、`jobs` 提供後續工作所需的最小 schema；`credentials` 已有參照與到期時間的 CRUD（`PgCredentialStore`），個人帳號 API／CLI（`auth connect/status/revoke`）已接線，執行仍待 worker。目前不建立 job executor、分類器或 artifact uploader。step／lane、phase、cost 與心跳隨事件交易更新；分類欄位留給後續分類功能。

## Lease、fencing 與人工回收

`DbLeasePool.acquire` 在單一交易內借齊具名和 typed 資源，使用 project advisory transaction lock 及唯一 claims；其他取得者以有上限的 backoff 等待，可取消。`timeoutMs: 0` 表示只試一次，遇到資源或 inventory lock 忙碌即失敗。DB pool 連線與 statement timeout 另行限制資料庫 I/O。typed `count` 以 canonical identity 計算容量。未傳 timeout 時，typed requests 預設等 10 分鐘，只有具名 resources 時預設 0；完全空的請求不碰 DB，release／renew 在同一 pool instance 內直接完成。空 lease 的 epoch 為 0，不可當作 `claimRun` 的資料庫 fence。

lease 回傳 `owner`、遞增 `epoch`、DB 時鐘計算的 `expiresAt`。worker 取得後呼叫 `store.claimRun(runId, lease)`，並只使用回傳的 fenced store 寫事件、`heartbeat`、`finishRun`；原本 unfenced store 的寫入也會被拒絕。`renew(lease, ttlMs)` 延長期限，所有檢查在取得 row lock 後重新比對 DB 時間。心跳不會自動續租，worker 必須另外 renew。

正常 release 前，caller 必須完成 stage 停止與能力撤銷。到期不會自動重借，claims 持續保留；舊 owner 的 renew／finish／release 都失敗。維護程序先呼叫 `quarantineExpired()` 隔離，之後由可信任的管理流程執行：

```typescript
await pool.recover(leaseId, async () => {
  await stopOldStageAndRevokeCapabilities();
  await confirmOldStageHasStopped();
});
```

這兩個函式由 executor／部署環境提供，不是本 PR 內建的遠端操作。callback 必須真正確認；丟出錯誤、DB 中斷或 process crash 都保留 quarantine 和 claims，修復後再執行 recover。不能用空 callback 或直接刪 claims 當作真實環境的回收。fencing 保護 metadata，無法單憑 SQL 阻止還活著的舊 stage 點擊外部網站，因此必須先確認停止。兩個並行 recover 只有最後取得的 recovery epoch 可以釋放。

## Immutable event chunks 與 committed cursor

完整 RunEvent 以 canonical NDJSON 存入 `EventObjects`，SQL `events` 只保留 seq／時間／kind／actor／step／chunk ID／offset。每塊最多 10,000 events 或 4 MiB；seq 嚴格增加、時間不遞減，可跳號。發送前先遮罩內容，metadata／artifact 也不得含 credential 值。

1. SQL 記錄 upload intent 與 checksum；物件 key 為 `events/<project>/<run>/<batch>/<sha256>.ndjson`。
2. `putImmutable` 上傳成功後，以一個 SQL 交易提交 event index、chunk 狀態、projection 與 run cursor。
3. reader 只讀 committed cursor 涵蓋的 chunks，驗證 SHA-256、bytes、seq／時間及筆數，不曝露半次 append。

`appendEvents` 維持嚴格的新事件契約；可重試傳送應使用 `appendChunk(runId, batchId, events)`，sender 在發送前持久化 batch ID 與相同內容。相同 ID／checksum 的已提交批次可重試，不同內容即拒絕；沒有盲目 `ON CONFLICT DO NOTHING`。換新 batch ID 不能重送已提交 seq。

物件 adapter 必須提供 create-only PUT（GCS `ifGenerationMatch=0`）、相同內容重試的驗證、完整 read 與冪等 delete；衝突不能覆蓋既有物件。GCS 實作由 [issue 1038](../../../ARCHITECTURE.md) 接手，這裡以本機 memory fake 驗證協定，供 [issue 1041](../../../ARCHITECTURE.md) 組裝。SQL 與 GCS 不具跨系統 ACID。

上傳後 crash 留下不可見的 intent／orphan。排程以 `cleanOrphans(graceMs)` 延後清理（至少 60 秒，實務應大於最長正常上傳時間）：先把過期 uploading intent 標為 abandoned，之後刪物件。清理失敗可重試；abandoned／cleaned batch 不能再次提交，需換 batch ID。永久保留 tombstone 以拒絕延遲 commit，但只有首次清理後 `max(graceMs, 24 小時)` 內的 cleaned tombstones 會重掃，處理「DELETE 後才完成的延遲 PUT」。重掃不延長窗口；回傳值只計本次成功處理的物件數。超過窗口的延遲 PUT 需由物件生命週期／對帳程序處理，物件 adapter 應限制上傳總時間小於窗口。committed chunks 永遠不由此方法刪除。

`readEvents(runId, afterSeq)` 只下載 last_seq 大於游標的 committed chunks，游標已追上時不讀物件。checksum 直接驗證原始物件 bytes，不重新編碼 parsed events 比第二次 hash；寫入 metadata、事件與 JSON key 會在 SQL／上傳前拒絕 NUL。

`repairEventIndex(runId)` 先擷取 committed cursor，在交易外讀取並驗證每個物件一次，再短暫鎖 run row 比對 cursor 並重建索引；並行 append 改變 cursor 就拒絕，需從新 snapshot 重試。checksum 不符時應先還原物件，不能憑空修補 payload。只允許可信任維護程序呼叫 repair／cleanup。

## 驗證

```bash
pnpm --filter @corvo/qa test src/db --maxWorkers=2
pnpm --filter @corvo/qa test:postgres
```

測試自動建立 `postgres:17-alpine` 容器、使用隨機公開 port、一次性隨機密碼和獨立 database／project，結束後刪容器。fixture 探測 Docker endpoint、localhost、`host.docker.internal`、Docker bridge gateway 與 PostgreSQL 容器位址，支援透過主機 Docker socket 執行的容器 runner；特殊網路可用 `TESTCONTAINERS_HOST_OVERRIDE` 指定可連線的 Docker 主機。這與僅開放 loopback 的開發用 Compose 分開。首次執行會下載 image。Docker 不存在或無 socket 權限時，整合 suite 名稱標示 `SKIP QA PostgreSQL integration: Docker unavailable or inaccessible` 並略過；使用 `--reporter=verbose` 可查看原因。已偵測到 Docker 卻無法啟動 PostgreSQL 時視為測試失敗，並顯示嘗試的主機與容器狀態。worker queue、execution、result notifications 與 flow status 的 suite 例外：沒有 Docker 就直接失敗，不會略過。純輸入與 file adapter 契約不需 Docker，持續執行。

整合測試覆蓋真實多連線交易、10 搶 4、canonical alias、partial rollback、續租等鎖跨 TTL、worker SIGKILL、斷線 rollback、quarantine／回收失敗、舊 token 拒絕、upload/commit 間斷、重試 response 遺失、orphan 與索引修復，以及空庫／前一版 migration 升級與舊欄位寫入相容。另涵蓋非 SQL 等待期間砍連線後子程序存活、超過 10 秒 migration、runtime 最小權限、repair 並行 cursor 衝突、尾端 chunk 讀取、有限 tombstone 重掃、NUL 與空 lease。

## Flow quarantine metadata

`0015_flow_lifecycle.sql` widens `qa.flow_statuses.status` to draft, review, active, quarantined
and retired, changes the column default to draft and adds first-run, acceptance and retirement
columns. Existing rows keep their status. QA Studio reads this table with a read-only session;
its role needs only SELECT. See the manual's flow lifecycle section.

Apply `0013_flow_quarantine.sql` for project-scoped flow status, immutable per-execution
quarantine decisions and entry notification receipts. These additive tables do not
alter existing run verdicts or file-backed artifacts. Grant runtime SELECT/INSERT/UPDATE
on `qa.flow_statuses`, `qa.flow_results`, `qa.quarantine_notifications`; stop older
workers before upgrading. Owner assembly, repeat history, release commands and
receipt recovery are described in [flow quarantine](flow-quarantine.md).
