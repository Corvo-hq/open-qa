# open-qa 使用手冊

從 [quickstart](../../../README.md) 開始。欄位以 [flow schema](flow-schema.md) 為準；
執行架構見 [architecture](../../../ARCHITECTURE.md)。

## 使用者旅程與驗證

照著功能寫：

```yaml
name: 通知設定的 toggle
steps:
  - do: 進 /settings/notifications
  - do: 點 Telegram 的 toggle
  - do: 確認 toggle 變成 off
```

照著使用者的旅程寫：

```yaml
name: 關掉 Telegram 通知後只會在 Discord 收到告警
steps:
  - do: 把告警通知改成只發到 Discord
  - run: testapp.break(...)
  - do: 在 Discord 等這次的告警卡片
    expect:
      - telegram.no_message: { contains: "{{run.marker}}", for: 10m }
```

## 秘密遮罩與分享阻擋

已註冊秘密與密碼欄位會遮罩；未知秘密、頁面文字與像素仍需人工審查。
掃描未通過（secret-leak、缺少或未完成）的 run 不可分享，`open` 也不會開啟其 `report.html`，只能在本機檢查 run 目錄；不要修改掃描收據。詳見 [素材政策](public-fixtures.md)。
