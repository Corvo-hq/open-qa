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
  - do: 在 Sample app 觸發一次服務錯誤，錯誤訊息帶上 {{run.marker}}
  - do: 在 Discord 等這次的告警卡片
    expect:
      - telegram.no_message: { contains: "{{run.marker}}", for: 10m }
```

## 秘密遮罩與分享阻擋

截圖會遮住表單欄位、iframe 和包含已登錄秘密的文字。可用目標設定的 `sensitiveSelectors` 指定其他敏感區域。Studio 會標示遮罩狀態不明的截圖，包含舊紀錄與可見的圖片或畫布；分享前請人工審查。
有 secret-leak 的 run 不可分享；不要修改掃描收據。詳見 [素材政策](public-fixtures.md)。
