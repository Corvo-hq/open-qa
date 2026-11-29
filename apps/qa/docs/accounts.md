# Consumer 帳號與資源

Framework 只管理 lease 生命週期與秘密遮罩；帳號、登入、產品 API 與 inventory 由 consumer 提供。通用 kind 包含 `app-user`、`telegram-user`、`telegram-group`、`discord-channel`、`email-inbox`。資源 ID 必須跨 kind 唯一。

使用 `QA_RESOURCE_POOLS` 設定 typed pools，或透過 [consumer hooks](consumer-hooks.md) 的 `setup`／`lease` 注入。產品 API、bot 名稱及組織權限不是 framework 預設。具體產品的操作指南放在 [consumer 帳號文件](../../../ARCHITECTURE.md)。

本機鎖位於 `~/.open-qa/locks`，session 位於 `~/.open-qa/sessions`。升級前須停止所有舊 worker；不能讓不同鎖根的版本同時借用帳號。舊 session 不讀取，重新登入即可。一次性資料轉換見 [切換契約](open-qa-compatibility.md)。
