# Framework fixtures

可離線執行的完整入門範例見 [local-web](../examples/local-web/README.md)；公開 fixtures、截圖、影片的來源與重建方式見 [合成素材清單](../docs/public-fixtures.md)。

`flows/` 與 consumer 範例使用 `web`、`app-user`、`appUser` 和 `product-bug`。framework 不保留產品舊名 fixture；一次性轉換的舊輸入與測試只在 consumer 的 `.qa/scripts/migrate-open-qa.test.ts`。DB 升級整合測試另保留來源值，以驗證 0016 與新 CHECK。

```bash
pnpm --silent qa validate
pnpm --silent qa validate apps/qa/fixtures/flows/changelog.flow.yaml --root apps/qa/fixtures/flows
pnpm --silent qa validate apps/qa/examples/consumer --root apps/qa/examples/consumer
```

`invalid/` 是刻意無效的 flow；`flows/group-binding.flow.yaml` 測試編譯器拒絕多 actor 的單一步驟，`flows/single-alert.flow.yaml` 測試編譯器拒絕 system actor 上使用 `run` 的步驟，不應將整個 fixtures 目錄當作通過案例。
