# Google 登录（Gmail、日历、云端硬盘……）

登录一次，助理和所有智能体都能用 Google 官方 MCP：Gmail、日历、云端硬盘、文档、表格、幻灯片、Tasks、通讯录和 Chat。

## 使用

在助理里说“看看今天的邮件”，点出现的 **登录** 按钮，在浏览器里同意即可。也可以在 **市场** 里点 Google 卡片登录。

- 助理住在 Linux 服务器上：在电脑上点登录，授权保存在那台服务器上，电脑关机后助理照常工作。
- 写好的邮件先显示成卡片，点 **发送** 才会发出。删除类操作每次都会先问。
- 授权保存在 `~/.hsocial/google/`（权限 0600），只发给 Google，不会显示在界面或日志里。

## 打包者需要做一次：注册 Google 客户端

Google 要求每个应用有自己的客户端。没有它时，登录按钮会提示“这个版本还没有配置 Google 登录”。

1. 在 [Google Cloud Console](https://console.cloud.google.com/) 新建一个项目。
2. 启用接口：

   ```bash
   gcloud services enable \
     gmail.googleapis.com gmailmcp.googleapis.com \
     calendar-json.googleapis.com calendarmcp.googleapis.com \
     drive.googleapis.com drivemcp.googleapis.com \
     docs.googleapis.com docsmcp.googleapis.com \
     sheets.googleapis.com sheetsmcp.googleapis.com \
     slides.googleapis.com slidesmcp.googleapis.com \
     tasks.googleapis.com tasksmcp.googleapis.com \
     chat.googleapis.com chatmcp.googleapis.com \
     people.googleapis.com
   ```

3. 在 **Google Auth Platform** 填写应用名称和联系邮箱，用户类型选 **External**，并在 **Data Access** 添加下面的权限。
4. 在 **Audience** 把自己的 Google 账号加为测试用户。
5. 在 **Clients** 新建客户端，类型选 **Desktop app**，勾选 **Use this client for an AI-powered agent**，然后下载 JSON。
6. 把 JSON 放到其中一个位置，不需要修改内容：
   - 只给自己用：`~/.hsocial/google/client.json`，然后执行 `chmod 600 ~/.hsocial/google/client.json` 并重启 hsocial。
   - 随安装包发布：`desktop/google-client.json`（已在 `.gitignore` 中），再打包。

如果 Chat 或某项权限用不到，用户可以在同意页取消勾选，其他服务不受影响。

### 公开发布前

- **Testing** 状态下，授权 7 天后失效，只有测试用户能登录。
- 改为 **In production** 但未通过审核时，会显示“未经验证”的警告，最多 100 个用户。
- Gmail 和云端硬盘的读取权限属于受限权限，公开发布需要通过 Google 的审核，可能还需要安全评估。

### 权限列表

```text
openid
email
https://www.googleapis.com/auth/gmail.modify
https://www.googleapis.com/auth/calendar.calendarlist.readonly
https://www.googleapis.com/auth/calendar.events.freebusy
https://www.googleapis.com/auth/calendar.events
https://www.googleapis.com/auth/drive.readonly
https://www.googleapis.com/auth/drive.file
https://www.googleapis.com/auth/documents
https://www.googleapis.com/auth/spreadsheets
https://www.googleapis.com/auth/presentations
https://www.googleapis.com/auth/tasks
https://www.googleapis.com/auth/contacts.readonly
https://www.googleapis.com/auth/directory.readonly
https://www.googleapis.com/auth/userinfo.profile
https://www.googleapis.com/auth/chat.spaces.readonly
https://www.googleapis.com/auth/chat.memberships.readonly
https://www.googleapis.com/auth/chat.messages.readonly
https://www.googleapis.com/auth/chat.messages.create
https://www.googleapis.com/auth/chat.users.readstate
```
