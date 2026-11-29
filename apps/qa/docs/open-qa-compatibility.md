# open-qa 格式與切換契約

我選一次性 consumer 資料轉換，因為 framework 不應知道任何被測產品的歷史名稱。產品映射與轉換工具放在 [consumer migration guide](../../../ARCHITECTURE.md)，不在 schema reader、hook worker 或 storage adapter 裡保留別名。

## 新格式

| 項目                        | 唯一 framework 名稱／行為                                                                                               |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| surface、lease、公開變數    | `web`、`app-user`、`lease.appUser`／`lease.app-user.*`                                                                  |
| classification              | `product-bug`、`test-case`、`env`、`flaky`、`agent`                                                                     |
| flow vocabulary／snapshot   | v2／新寫 v6；v1–v5 shape 仍可讀，但 surface 必須先轉換                                                                  |
| CLI／private env            | `open-qa`、`OPEN_QA_PI_CONFIG`、`OPEN_QA_DEBUG`                                                                         |
| session／locks／scratch     | `~/.open-qa/sessions`、`~/.open-qa/locks`、`~/.cache/open-qa`                                                           |
| artifacts／report resources | `open-qa-runs/`、`open-qa-asset:N`                                                                                      |
| E2B                         | owner `open-qa`、schema `2`、template `open-qa-stage-*`                                                                 |
| notification                | enqueue 持久化解析後的 context，不補預設欄位；送出時缺 `checkContext` 才用 `open-qa/smoke`；可明設任意 consumer context |
| PR comment                  | 只更新同 project／flow、同 app 的 `open-qa:result:` marker                                                              |

`@corvo/*` npm scope、email／status 套件依賴與現有 compose DB 名稱依任務補充留到拆分票；見 [完整名稱盤點](../../../ARCHITECTURE.md)。一般 `QA_*` 環境變數、HTTP control、run events 與 rrweb index 的結構版本不變。未知 category／surface 不能靠讀取別名通過。

surface／lease 名稱進入 step hash，所以舊 cache 自然 miss；`FLOW_SCHEMA_VERSION` 本身不進 cache key。不搬移舊 cache，也不改寫歷史 run 的 hash。

## 切換與限制

先停止並排空舊 worker、通知及所有 lease，再轉換 consumer flow／run／snapshot，重新產生 pools、重新登入，成套更新 host 與 E2B image。新舊鎖根不可同時使用。舊 session、cloud namespaces、E2B ownership 與 comment marker 沒有 fallback；舊雲端錄製由舊版工具封存與清理，新版不接管。這是明確的相容性中斷，不宣稱舊資料直接可讀。

## DB 變更（待 owner 核准）

尚未套用的 0016 先更新 `classification_labels.category`、`classification_labels.predicted.category`、`runs.classification`、`runs.metadata.failureClassification.category`、`flow_statuses.latest_repeat.runs[].category`，再為前四處加上只接受新分類的 CHECK。其他 JSON 欄位不變。歷史 migration 不改；0016 的舊值字面量僅作轉換來源，升級測試用來證明轉換與拒寫，並非 runtime 定義。

只在隔離本機 PostgreSQL 驗證，未套用任何共用 DB。migration transaction 失敗會完整回滾，journal 重跑不重複套用。本次不提供 downgrade migration：不得只降套件；需停止服務，由 owner 從完整備份還原 DB 與配套版本，或另審反向 migration（需先移除新 CHECK 並轉回五處資料）。

升級前必轉的本機 run、DB snapshot、DB resource kind，以及未轉後果、預檢查和備份還原損失，見 [consumer 切換清單](../../../ARCHITECTURE.md)。

## 公開套件支援平台

僅支援 Linux x64（glibc）及固定的 Node 22 版本。macOS、Windows、ARM、Alpine musl 與 Node 24 不在支援範圍。
