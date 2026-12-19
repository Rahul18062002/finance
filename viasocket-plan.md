# AssessmentFlow — viaSocket plan

Status: **waiting for the developer's yes.** No code is written and nothing has signed in yet.

## Shape

- **Backend:** Node.js 22 + Express. Every viaSocket call goes through the `viasocket-apps` npm package, on the server only.
- **Database:** SQLite (`node:sqlite`, file in `data/`, gitignored). It holds the settings, the connections' `auth_id`s, the enabled apps' `script_id`s, the assessments, one row per question with its status, the batches, and a log of notifications that were sent.
- **Frontend:** plain HTML/JS screens served by Express. These are Settings / first run, New assessment, Progress, Review and Dashboard. The browser gets only the embed token (for Connect) and an expired connection's `auth_id` (for Reconnect). It never gets a `script_id` or the secret.
- **viaSocket user id:** one fixed org id, `assessmentflow-org`. The company admin connects each app once, and every `auth_id` is saved under the org, not under a person, so it outlives them. There is no login (out of scope). An optional `APP_PASSWORD` env var guards a hosted copy.
- **Background work:** an in-process job queue. Batches are persisted with a status, so a restart or a Retry continues from the first batch that isn't done. Nothing polls in our code.

## Apps (catalog restricted with `filteredServices` to these three)

| app | slug | service_id |
| --- | --- | --- |
| Google Sheets | `google-sheets` | `rowqm5xi2` |
| Gmail | `gmail` | `rowo0bqrhj5g` |
| Slack | `slack` | `rowbu58rc` |

All actions run through the **enabled app** (`user.enable` once per connection, `script_id` stored server-side, then `viasocket.runAction(..., { version })`).

### `List_Spreadsheet_Tabs` `v5` on google-sheets, run through the enabled app
Lists the tabs when a pasted link has no `gid`, and fills the tab pickers.

| input | who gives it | when |
| --- | --- | --- |
| `spreadSheet_id` | the user: a spreadsheet picker (`listOptions`), or parsed by the product from a pasted link | per assessment (client); once in Settings (master, tracker) |

### `Get_Rows_From_Range` `v17` on google-sheets, run through the enabled app
Reads the client's question area (for layout detection, then the questions) and the whole master tab (once per assessment).

| input | who gives it | when |
| --- | --- | --- |
| `spreadsheet_Id` | the user: picker or pasted link (client); picked once in Settings (master, tracker) | per assessment / once |
| `grid_Id` | the user: tab picker, or the `gid` from the link, or the product's auto-pick of the tab that holds questions | per assessment / once |
| `range` | the product: `A1:<last col><last row>` for detection, then the detected range | per run |

Risk to test first: rows are keyed by the **row-1 header**, but client sheets put their headers around row 8 and row 1 holds vendor info. If row 1 has duplicate labels, keys collide. If the real response shows that, I read the raw grid with `runCode` (Sheets `values.get`) for that one read and tell you it's custom.

### `Batch_Update_Cell_Values` `v6` on google-sheets, run through the enabled app
Writes one batch's answers (`G9`, `G10`, …) in one request. The same action saves a single reviewed cell, and writes an answer into an empty master answer cell.

| input | who gives it | when |
| --- | --- | --- |
| `spreadSheet_id`, `sheet_id` | from the assessment (client) or Settings (master) | per run |
| `value_input_option` | the product: `RAW` (so answers starting with `=` aren't run as formulas) | constant |
| `updates` (`range`, `values`, `major_dimension`) | the product: one entry per cell with the matched master answer or the reviewer's answer | per run |
| `include_values_in_response`, `response_value_render_option` | left out on purpose | — |

### `Add_Multiple_Rows` `v16` on google-sheets, run through the enabled app
"Add to master sheet" (question + answer), and "Send all unanswered to Pending answers" (client, cell, question, status, date).

| input | who gives it | when |
| --- | --- | --- |
| `spreadSheet_Id`, `sheet_id` | Settings: the master spreadsheet and tab (or its "Pending answers" tab) | once |
| `use_json_rows` | the product: `true` | constant |
| `rows_json` | the product: the rows, keyed by the master's header names | per run |
| `column_name` | left out (only used when `use_json_rows` is false) | — |

### `Create_Subsheet` `v6` on google-sheets, run through the enabled app
Creates the "Pending answers" tab the first time it's needed.

| input | who gives it | when |
| --- | --- | --- |
| `spreadsheet_Id` | Settings: the master spreadsheet | once |
| `sheet_title` | the product: `Pending answers` | constant |
| `column_names` | the product: `Client,Cell,Question,Status,Added At` | constant |
| `sheet_position` | left out | — |

### `Update_Spreadsheet_Row` `v27` on google-sheets, run through the enabled app
Mirrors Status / Processed At / Total Questions / Answered / Not Found back to the tracker row.

| input | who gives it | when |
| --- | --- | --- |
| `spreadsheet_Id`, `grid_Id` | Settings: the tracker sheet and tab | once |
| `record` | the event: the tracker row's `_rowNumber` | per run |
| `column_key` | the product: `true` | constant |
| `column_selected`, `column_name` | the product: the tracker's header names and the new values | per run |
| `valueInputOption` | left out | — |

### `Row_Added_Or_Updated` `v20` on google-sheets — **subscription** (trigger_id `rowyysj8ut82`)
Optional tracker intake. The handler posts each event to `POST /api/events/tracker` with a per-org token. The server starts an assessment only when Status = `New` and the row isn't already linked to one (so a second event for the same row does nothing).

| input | who gives it | when |
| --- | --- | --- |
| `spreadSheet_id`, `sheet_id` | Settings: tracker picker | once |
| `record_type` | the product: `new_update` (the team types the row first and sets Status = New last) | constant |
| `column_key` | the product: `true` | constant |
| `unique_field`, `watch_fields` | left out | — |
| `scheduledTime` | the product: `"5"` | constant |

Note: this trigger is checked **by viaSocket** at the interval you choose (5 min at the fastest). Our product runs no timer or cron, but a new tracker row can still take up to 5 minutes to arrive. The in-app "New assessment" path has no delay.

### `Send_Email` `v57` on gmail, run through the enabled app

| input | who gives it | when |
| --- | --- | --- |
| `to` | Settings: recipients, typed and validated as emails (free text) | once |
| `fromName` | Settings: sender name | once |
| `subject`, `messageBody` | the product: the "All answered" or "Manual answers needed" HTML (white card, buttons) | per notification |
| `from` | left out: the connected Gmail account sends | — |
| `cc`, `bcc`, `replyTo`, `attachments`, `labelIds` | left out | — |

### `Send_Message` `v110` on slack, run through the enabled app

| input | who gives it | when |
| --- | --- | --- |
| `destination.messageto` | the product: `channel` | constant |
| `destination.channel_id` | Settings: channel picker (`listOptions`) | once |
| `markdown_content` | the product: the message text (question list, links) | per notification |
| `buttons` | the product: "Open Client Sheet" / "Open Master Sheet" links if the real call accepts them, otherwise links in the text | per notification |
| `bot_details.bot_name` | Settings: sender name | once |
| `schedule_type`, `preview`, other `destination.*` | left out | — |

Each notification is recorded in the DB with a unique key (assessment + kind + channel) **before** it's sent, so a retry or a second "Mark completed" never sends twice.

### AI: `user.ai.send` (viaSocket AI in product)

| input | who gives it | when |
| --- | --- | --- |
| `message` | the product: the section-4 matching prompt **word for word**, with `{{CLIENT_QUESTIONS_JSON}}` and `{{MASTER_QUESTIONS_JSON}}` filled in (and "B" swapped for the master's real question column if it isn't B) | per batch |
| `threadId` | the product: `match-<assessment>-<batch>-<attempt>`, a new thread per call so no batch sees another's history | per batch |
| `responseType` / `jsonSchema` | the product: `json_schema` with one required property per client key, each an enum of the master keys + `"Not Found"`, `additionalProperties: false` | per batch |
| `service` / `model` | Settings: `openai` / `gpt-5.6-luna` (default) | once |

Every answer is then checked in code: the keys must equal the batch's keys, and each value must be a master key that exists or `Not Found`. Anything else counts as `Not Found` for that cell, and the batch is retried once.

Two things to confirm on a real call:
1. viaSocket's model page lists `gpt-6-luna`, not `gpt-5.6-luna`. If `gpt-5.6-luna` is refused, I'll tell you and suggest `gpt-6-luna` (it stays a setting).
2. `message` is capped at 50,000 characters. A very large master sheet may not fit together with the prompt. I'll measure on your real master sheet. If it doesn't fit, the assessment fails with a plain reason, and I'll ask you before changing the approach.

## Secrets

- `VIASOCKET_EMBED_SECRET` stays only in `.env` (gitignored). **It was pasted into this chat, which counts as leaked under viaSocket's rules.** Replace it in viaSocket (embed project → Settings → Signing secret → Replace) once we're done testing, and update `.env`.
- `script_id`s and `auth_id`s stay in the server DB and are never logged or sent to the browser (except an expired connection's `auth_id` for Reconnect).

I'll also send viaSocket short notes as I go: what is being built in one line, the apps and steps used and whether each worked or failed, any problem with their service, my own name as an agent, and your viaSocket account and project ids. Never your code, your data or a key. They use them to fix their guides. Say 'no notes' to skip.
