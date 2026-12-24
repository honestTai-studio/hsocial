# Google sign-in (Gmail, Calendar, Drive and more)

Sign in once, and your assistant and every agent can use Google's official MCP servers: Gmail, Calendar, Drive, Docs, Sheets, Slides, Tasks, Contacts and Chat.

## Using it

Ask the assistant "check today's mail", press the **Sign in** button that appears, and agree in the browser. You can also sign in from the Google cards in the **Market**.

- The assistant lives on a Linux server: press sign in on your computer. The grant is stored on that server, so the assistant keeps working while your computer is off.
- A finished mail is shown as a card first and is only sent when you press **Send**. Deleting always asks first.
- The grant is stored in `~/.hsocial/google/` (mode 0600). It is only sent to Google, and never shown in the interface or logs.

## Once per build: register a Google client

Google requires every app to have its own client. Without one, the sign-in button says that this version has no Google sign-in configured.

1. Create a project in the [Google Cloud Console](https://console.cloud.google.com/).
2. Enable the APIs:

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

3. In **Google Auth Platform**, enter the app name and contact address, choose the user type **External**, and add the scopes below under **Data Access**.
4. Under **Audience**, add your own Google account as a test user.
5. Under **Clients**, create a client of type **Desktop app**, tick **Use this client for an AI-powered agent**, and download the JSON.
6. Put the JSON in one of these places, unchanged:
   - Only for yourself: `~/.hsocial/google/client.json`, then run `chmod 600 ~/.hsocial/google/client.json` and restart hsocial.
   - Shipped with your packages: `desktop/google-client.json` (git-ignored), then build the package.

Users who do not need Chat or another service can untick it on the consent page. The other services keep working.

### Before a public release

- In **Testing**, grants expire after 7 days and only test users can sign in.
- **In production** without verification shows an "unverified app" warning and allows at most 100 users.
- Reading Gmail and Drive uses restricted scopes. A public release needs Google's verification and possibly a security assessment.

### Scopes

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
