# GCS artifacts adapter

> Framework 只讀中性名稱；升級前須轉換 consumer 舊資料，見 [切換契約](open-qa-compatibility.md)。

本頁對應 [GCS artifact store](../../../ARCHITECTURE.md)。`@corvo/qa/gcs` 是供 conductor／worker 組裝的 adapter，CLI 不會自動切換雲端儲存，也沒有新增雲端憑證旗標。實際 E2B＋GCS 驗收**待 orch 實跑**；本次只用 fake bucket、fake signer、本機 PostgreSQL 與 loopback browser。

## 組裝與提交順序

```ts
import { SecretRedactor } from "@corvo/qa-engine";
import type { Artifact } from "@corvo/qa-engine/protocol";
import {
  createGcsClient,
  GcsArtifactStore,
  GcsEventObjects,
  PgArtifactCatalog,
  periodicFlush,
} from "@corvo/qa/gcs";

// db、projectId、stage、runId 來自已驗證授權的 conductor。
const objects = createGcsClient("open-qa-runs");
// Queue worker：使用 createJobExecution 傳給 publish 的 catalog；或顯式綁定當次 job token。
const catalog = new PgArtifactCatalog(db, projectId, jobToken);
const artifacts = new GcsArtifactStore(objects, projectId, catalog);
const events = new GcsEventObjects(objects, projectId); // 注入 PgRunStore
const redactor = new SecretRedactor();
redactor.add(privateRunSecrets); // 只留在 worker 記憶體

async function prepareSnapshot() {
  const inventory = await stage.flushArtifacts({
    destination: { type: "signed-urls", urls: {} },
  });
  if (!inventory.snapshot) throw new Error("Stage snapshot unavailable");
  // Persist this handle and inventory before signing. Retry uploadSnapshot with them.
  return { snapshot: inventory.snapshot, artifacts: inventory.artifacts };
}

async function uploadSnapshot(inventory: { snapshot: string; artifacts: Artifact[] }) {
  const snapshotId = inventory.snapshot;
  const destination = await artifacts.uploadDestination(
    runId,
    snapshotId,
    inventory.artifacts.map((artifact) => artifact.path)
  );
  const uploaded = await stage.flushArtifacts({ destination });
  await artifacts.scanUpload(
    runId,
    snapshotId,
    uploaded.artifacts,
    redactor,
    privateScratchDirectory
  );
  await artifacts.commitUpload(runId, snapshotId, uploaded.artifacts);
}
```

Queue worker 的 `publish(job, root, redactor, catalog)` 會取得已綁定當次 job 的 catalog，應直接傳給 `GcsArtifactStore`。
`recordScan`、`commit`、`clear` 每次寫入交易都先鎖 job，再驗 project/run、owner、epoch 與 DB 時間 lease；
upload 在交易外完成後，真正 commit 的交易仍須重驗，不能沿用 upload 前的通過結果。
過期或舊 epoch 的晚到 upload 可能留下私有 object，但不能更新 catalog、pending／published scan receipt 或清除索引。
不帶 token 的 catalog 仍可讀取；寫入有 job 的 run 時一律拒絕，只有原本沒有 job 的 run 保持既有寫入方式。
完成 job 後不能拿舊 token 再發布，publisher 必須在 queue finish 前完成。

SQL run 必須已存在，連到同專案的 batch，metadata 設定 `recordKeep: "all" | "failed"`。`PgArtifactCatalog.recordScan` 僅供可信任 worker 寫入掃描結果，不能從 HTTP／stage 回傳內容直接收 receipt。`scanUpload` 下載未發佈的指定 snapshot 到私有暫存目錄，沿用完整 artifact scanner，包含 gzip、JSON、report 內嵌資源；結束即刪除暫存。單檔 64 MiB、總量 256 MiB、10,000 檔限制採 fail closed。K51 本機暫存請放 `~/.cache/sample-k1038/`，不要用 `/tmp` 存大檔。

`periodicFlush(flushNextSnapshot, signal, 30000)` 應在 run 開始時啟動並保留其 Promise；每次 callback 先 `prepareSnapshot()`，持久化 stage 回傳的 snapshot handle 與 inventory，再 `uploadSnapshot(inventory)`。失敗時沿用同一 handle 與完整清單重試；URL 到期可重新簽名，但不能重新準備 inventory 或自行產生替代 handle。呼叫不重疊，失敗會 reject，conductor 必須標記 durability incomplete。結束時取消並 await pump，`recordStop` 後再做最後一次 flush。不可只在 sandbox 回收時上傳。錄製持續進行時 signed flush 可執行；原 directory flush 仍須停止錄製。不帶 handle 的空清單會準備 inventory，不會上傳；帶 handle 的空清單可重新取得原 inventory。非空清單必須帶 handle 並涵蓋所有檔案。E2B executor 的 client 對 signed flush 直接轉送 HTTP stage，不經本機下載 wrapper；directory flush 保留原下載流程。

每個 snapshot 都是 immutable；stage 在準備 inventory 時就同步凍結實際 bytes，簽名等待、PUT 與 412 重試皆共用這份資料，不再 save 或讀取持續錄製中的檔案。每個 driver 只保留一份、最多 256 MiB；準備下一份會使舊 handle 失效，close 會釋放資料。上傳中不得重新準備。stage 重啟或 handle 失效時回 409，必須準備全新 snapshot，不能用舊 ID 上傳新 bytes。不同 snapshot 使用不同路徑，因此後到的舊 snapshot 不會覆寫新資料。conductor 須依序提交同一 run 的 snapshot。新 snapshot 要重新掃描；同一 snapshot 重送遇到 HTTP 412 只代表物件已存在，worker 仍須核對完整 bytes、hash 與可信任 receipt 後才提交 SQL。提交前會檢查 manifest、replay index、checkpoint 與資源引用，缺少 chunk／asset 或 digest 不符即拒絕發布。掃描先寫 `metadata.artifactScanPending`；只有 SQL 發布交易成功才同步更新 catalog 與 `metadata.artifactScan` 中的已發布證據。B 掃描完成但尚未提交、worker crash 或交易 rollback 時，已發布 A 的收據及下載保持有效；retention／verdict 政策仍會重驗。stage 或 worker 中斷時，未提交的物件不可讀；artifact orphan 由 bucket lifecycle 回收，沒有提前刪除仍可能被重試的 snapshot。

`PgRunStore` 的安全事件另走 `GcsEventObjects`：先建立 SQL upload intent，再以 generation-match=0 上傳 immutable NDJSON，最後 SQL 交易提交事件索引與 committed cursor。重試沿用 batch ID；`cleanOrphans(graceMs)` 最小 60 秒，沿用既有 abandoned intent／24 小時重掃規則。只讀已提交 chunks，不可從 bucket 列舉拼出事件。`GcsEventObjects.read` 也能讀同 project 的完整 artifact key，供已完成 run/path 授權的 server repository 使用；它本身不取代 HTTP 層授權。

## 路徑、授權與連結

- replay／report：`open-qa-runs/<project>/<batch>/<run>/<snapshot>/<relative path>`；保留 `views/<view>/<n>.ndjson.gz`、`index.json`、`assets/`、`shots/`、manifest 與事件，不產生 MP4／Playwright trace。資源目前每 run/snapshot 隔離，不跨 run 共用。
- 安全事件：`open-qa-runs/events/<project>/<run>/<chunk batch>/<sha256>.ndjson`。
- 上傳 reservation 只記物件 key，先持久化再發 PUT URL；不存簽名、憑證或 artifact 內容。
- project 在 adapter 建立時固定；run、batch、snapshot 與相對路徑先驗證，再讀物件。SQL 查詢皆綁 project/run。禁止 traversal、絕對路徑、保留檔案與超限 inventory。
- PUT URL 最長 1 小時，限定單一 object、`application/octet-stream`、`x-goog-if-generation-match: 0` 與 `Cache-Control: private, no-store`。stage 只接受 HTTPS `storage.googleapis.com`，不跟隨 redirect，不需 ADC／SA key。
- `reportUrl(runId)` 最長 7 天；`signedUrl(runId, path, ttlMs)` 不得超過 7 天，且都截斷到 run 的 30 天期限。每次發 URL 先驗證 scan、scope、retention 與實際 bytes/hash。SDK 自動重試關閉，錯誤只回固定分類，簽名 URL 不寫 log。
- GCS 物件 metadata 為 private/no-store；下載強制 attachment 和 octet-stream。下載 HTML 後以獨立檔案離線開啟，不能掛到 Studio 主 origin 執行。P5 前通知可用這個 7 天連結；P5 後主連結改 authenticated scoped Studio URL，此 adapter 不實作通知或 UI。
- `downloadArtifact(authorize, signal)` 的 authorize 每次都要重新驗證使用者 project/run/path 權限並回傳 `{url, expiresAt}`。只在 403 重授權一次；404、已過期 grant、權限拒絕或再次 403 都終止，不無限 retry。也可重新驗證後由使用者另開新下載流程。

## 保留與清除

bucket 維持 [infra](../examples/self-hosted/README.md) 的 30 天 Delete lifecycle，版本與 soft delete 關閉；lifecycle 非同步，adapter 從 run 開始第 30 天起主動拒絕發新連結。不是每次發 URL 重設保留期限。

`keep: failed` 通過時，worker 先提交 passed verdict 與 recordKeep，再執行 `pruneRecordings(runId)`，確認完成後才提供報告。清理會把舊 replay、manifest、assets、截圖、stage 事件及內嵌 report 的物件覆寫成空 generation，清除 SQL artifact 索引；安全事件 chunks 保留。已發出 GET 只會取得空內容，已發出 create-only PUT 不能重新建立內容。reservation 也覆蓋尚未抵達的 PUT。空 marker／reservation 留到 30 天 lifecycle，沒有保留錄製內容。清理失敗要重試並阻擋分享，不可視為成功；不可在清理完成前把 sandbox 視為已完成回收。

使用 `recordingFreeReport(runId)` 產生通過摘要，在可信任 worker 掃描並以 `catalog.recordScan` 存新 receipt 後，呼叫 `put` 存 `report.html`，再取得 `reportUrl`。通過 run 的報告必須逐 byte 符合此固定摘要，不能以舊 receipt 重新匯出含錄製的報告。重跑清理會保留這份安全摘要。此摘要只含 run ID、passed 與錄製已移除說明；完整安全事件仍留在事件儲存。failed／inconclusive run 繼續保留已掃描的完整離線報告。

## 本機驗證與真雲端驗收

```bash
pnpm --filter @corvo/qa test src/adapters/gcs --maxWorkers=2
pnpm --filter @corvo/qa-stage test src/signed-artifacts.test.ts src/page-recording.test.ts --maxWorkers=2
```

第一組使用 fake GCS，PostgreSQL fixture 自動建立與移除本機 Docker 容器；第二組只用 fake fetch 與 loopback browser。沒有 Docker 時 PostgreSQL 部分會明示 skip，不能算 SQL 驗收通過。

**以下待 orch 實跑；本次未執行。**

1. 管理員依 infra 建立／確認 QA bucket 30d、private、no versioning／soft delete。可信任 conductor 用 Workload Identity/ADC；除 bucket objectUser，無 key 的 signer 另需對指定 signing SA 的 `iam.serviceAccounts.signBlob` 最小權限（參考 [官方 V4 signing](https://cloud.google.com/storage/docs/access-control/signing-urls-with-helpers)）。原 infra 腳本刻意不授予 Token Creator；需由管理員另外決定最小 custom role／SA IAM，不要為此放寬產品權限。
2. 在獨立 QA worker 組裝上面的 adapter 與 E2B stage，用有字型、圖片的 loopback／QA fixture 執行 run，期間至少完成兩次 periodic flush。stage 只收到 signed URLs，確認沒有 ADC／GCS token／SA key。關掉 sandbox 後下載 report，離線開啟仍可重播，斷網沒有 staging 請求；確認 response attachment/no-store。
3. fake 測試以外，讓一個 PUT 後 worker 在 SQL commit 前終止；重啟同 snapshot／chunk ID，事件只出現一次。再執行 orphan 清理，已 committed 事件仍可讀。
4. passed + keep:failed 執行清理，確認所有舊物件內容已空、舊 GET 無錄製、晚到 PUT 412，報告只有安全摘要；failed run 的資源完整。查另一 project/run/artifact 必須拒絕。
5. 縮短測試 grant 或撤銷授權模擬 403，重新授權一次可取得新連結；404／expired 不迴圈。檢查 V4 PUT 1h、report GET 7d 與第 30 天 adapter 拒絕的時間邊界。只記通過／失敗，不貼 URL query、secret 或 artifact 私有內容。
