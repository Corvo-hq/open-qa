# 獨立 consumer 範例

這個目錄可當作 `--root`：`fixture.seed` 透過 manifest 註冊，`workspace.ready/reset` 使用公開 `defineHook`。只有合成 fixture，不需要 被測產品 帳號、產品 API 或環境設定。

在已安裝 `@corvo/qa` 與其公開依賴的專案，把此目錄複製成 `.qa`，即可執行 `open-qa validate .qa --root .qa`。目前 repo 的套件仍是 JIT source，完整打包另行處理；本地可執行：

```bash
pnpm qa validate apps/qa/examples/consumer --root apps/qa/examples/consumer
pnpm --filter @corvo/qa exec vitest run src/hooks/consumer.test.ts
```

第二個命令會將這份範例複製到獨立暫存專案，連結公開套件入口，使用 fake stage/runtime/lease 執行完整 flow；不會呼叫真實模型或產品服務。browser surface 使用 `web`，並不要求 被測產品 網域；舊 surface `web` 與 CLI 名稱 `open-qa` 仍可讀／可用。新增產品行為請參考 [擴充契約](../../docs/consumer-hooks.md)。
