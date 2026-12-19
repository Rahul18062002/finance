// Every viaSocket call goes through here, on the server only.
import { ViaSocket } from 'viasocket-apps'
import { db, now } from './db.js'

export const viasocket = new ViaSocket({
  orgId: process.env.VIASOCKET_ORG_ID,
  projectId: process.env.VIASOCKET_PROJECT_ID,
  secret: process.env.VIASOCKET_EMBED_SECRET
})

// Tests only (AF_FAKE=1): an in-memory stand-in for viaSocket, so every flow can run without real accounts.
const FAKE = process.env.AF_FAKE === '1' ? (await import('../test/fake-viasocket.js')).fake : null

// One fixed viaSocket user for the whole company: connections belong to the org, not to whoever clicked Connect.
export const ORG_USER = 'assessmentflow-org'
export const orgUser = () => (FAKE ? FAKE.user : viasocket.user(ORG_USER))

// The only apps this product uses, with the action/trigger ids the Connect popup asks consent for.
export const APPS = {
  'google-sheets': {
    name: 'Google Sheets',
    serviceId: 'rowqm5xi2',
    logo: 'https://stuff.thingsofbrand.com/google.com/images/img4_googlesheet.png',
    actions: ['rowew4bwgsqk', 'rowfz61wiorf', 'rowfudy5tu2q', 'row1qvdf0nuc', 'rowtc0ud5uci', 'rowpqyy2f4mq', 'rowyysj8ut82']
  },
  gmail: {
    name: 'Gmail',
    serviceId: 'rowo0bqrhj5g',
    logo: 'https://stuff.thingsofbrand.com/gmail.com/images/imge_idrA5FDGTH_1763454052978.svg',
    // Send Email, Reply To Thread, and the New Email Arrives trigger (questions by email)
    actions: ['rowogelpy0h6', 'rowpco656a3b', 'row9ls2itxoc']
  },
  slack: {
    name: 'Slack',
    serviceId: 'rowbu58rc',
    logo: 'https://stuff.thingsofbrand.com/slack.com/images/img668216333e_slack.jpg',
    // Send Message, and the New Message in Channels trigger (questions asked in Slack)
    actions: ['row1jrbor', 'rowhgo2uqw41']
  },
  'google-docs': {
    name: 'Google Docs',
    serviceId: 'row14rstzmzo',
    optional: true,
    logo: 'https://stuff.thingsofbrand.com/google.com/images/imgc_Google_Docs.png',
    // Get Document Content, Create Tab in Document
    actions: ['row8rsv3aaol', 'rowjl0anyuo2']
  }
}

// Actions and the versions this code was written against (from each action's page).
export const ACT = {
  listTabs: ['google-sheets', 'List_Spreadsheet_Tabs', 'v5'],
  readRange: ['google-sheets', 'Get_Rows_From_Range', 'v17'],
  batchUpdate: ['google-sheets', 'Batch_Update_Cell_Values', 'v6'],
  addRows: ['google-sheets', 'Add_Multiple_Rows', 'v16'],
  updateRow: ['google-sheets', 'Update_Spreadsheet_Row', 'v27'],
  createTab: ['google-sheets', 'Create_Subsheet', 'v6'],
  sendEmail: ['gmail', 'Send_Email', 'v57'],
  sendSlack: ['slack', 'Send_Message', 'v110'],
  replyEmail: ['gmail', 'Reply_To_Thread', 'v19'],
  docContent: ['google-docs', 'Get_Document_Content', 'v12'],
  docTab: ['google-docs', 'Create_Tab_in_Document', 'v3']
}

// Triggers this product subscribes to. trigger_id is what sampleEvent takes.
export const TRIGGERS = {
  tracker: { app: 'google-sheets', key: 'Row_Added_Or_Updated', version: 'v20' },
  email: { app: 'gmail', key: 'New_Email_Arrives', version: 'v13' },
  slack: { app: 'slack', key: 'New_Message_in_Channels', version: 'v29' }
}
export const TRIGGER_IDS = {
  tracker: 'rowyysj8ut82',
  email: 'row9ls2itxoc',
  slack: 'rowhgo2uqw41'
}

export class UserError extends Error {
  constructor(message, cause) { super(message); this.userMessage = message; this.cause = cause }
}

export function getConnection(app) {
  return db.prepare('SELECT * FROM connections WHERE app = ?').get(app) || null
}

/** Saves a connection after checking the auth_id really is one of the org's connections for that app. */
export async function saveConnection(app, authId) {
  if (!APPS[app]) throw new UserError('That app is not used by AssessmentFlow.')
  const conns = await orgUser().listConnections()
  const c = conns.find((x) => String(x.id) === String(authId))
  if (!c || c.service_id !== APPS[app].serviceId) throw new UserError(`We couldn't confirm the ${APPS[app].name} connection. Please try Connect again.`)
  const existing = getConnection(app)
  let scriptId = existing && existing.auth_id === String(authId) ? existing.script_id : null
  if (!scriptId) {
    // Look for an enabled app before enabling: each enable makes a new flow.
    scriptId = await orgUser().findEnabled(app)
    if (!scriptId) scriptId = (await orgUser().enable(app, String(authId))).scriptId
  }
  db.prepare(`INSERT INTO connections (app, auth_id, script_id, label, connected_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(app) DO UPDATE SET auth_id = excluded.auth_id, script_id = excluded.script_id, label = excluded.label, connected_at = excluded.connected_at`)
    .run(app, String(authId), scriptId, c.connection_label || null, now())
}

/** Connection status for the Settings screen. Only an expired connection's auth_id leaves the server (to reconnect it). */
export async function connectionStatus() {
  let live = []
  try { live = await orgUser().listConnections() } catch { /* shown as unknown */ }
  return Object.entries(APPS).map(([app, meta]) => {
    const saved = getConnection(app)
    const remote = saved && live.find((x) => String(x.id) === saved.auth_id)
    const expired = !!(remote && remote.isExpired)
    const missing = !!(saved && live.length && !remote)
    return {
      app, name: meta.name, logo: meta.logo, serviceId: meta.serviceId, actions: meta.actions, optional: !!meta.optional,
      connected: !!saved && !missing, expired, label: saved?.label || null,
      reconnectAuthId: expired ? saved.auth_id : null
    }
  })
}

const friendly = (app, e) => {
  const msg = String(e?.message || e || '')
  const name = APPS[app]?.name || app
  if (/Auth data not found|Invalid authentication/i.test(msg)) return `The ${name} connection was removed. Reconnect ${name} in Settings.`
  if (/expired|invalid_grant|unauthori[sz]ed|401/i.test(msg)) return `The ${name} connection has expired. Reconnect ${name} in Settings.`
  if (/paused/i.test(msg)) return `The ${name} connection is paused in viaSocket.`
  if (app === 'google-sheets' && /not found|404|permission|403|does not have/i.test(msg)) return "We couldn't open this sheet — make sure the connected Google account can view and edit it."
  if (app === 'google-sheets' && /Unable to parse range|invalid range/i.test(msg)) return "We couldn't read that part of the sheet. Check the tab, columns and rows."
  if (app === 'google-docs' && /not found|404|permission|403/i.test(msg)) return "We couldn't open this document — make sure the connected Google account can view it."
  if (app === 'slack' && /channel_not_found|not_in_channel/i.test(msg)) return 'Slack could not post to that channel. Invite the connected Slack account to it, or pick another channel.'
  if (/429|rate/i.test(msg)) return `${name} is busy right now. Please try again in a minute.`
  return `${name} didn't accept the request. Please try again; if it keeps failing, reconnect ${name} in Settings.`
}

/** Runs one action through the org's enabled app. Raw errors are logged on the server and turned into plain words. */
export async function run(act, inputData) {
  const [app, key, version] = act
  const conn = getConnection(app)
  if (!conn?.script_id) throw new UserError(`Connect ${APPS[app].name} in Settings first.`)
  let res
  try {
    res = FAKE ? await FAKE.run(app, key, inputData) : await viasocket.runAction(conn.script_id, key, inputData, { version })
  } catch (e) {
    console.error(`[viasocket] ${key} failed:`, e?.status, String(e?.message || e).slice(0, 500))
    throw new UserError(friendly(app, e), e)
  }
  // An action can answer an error inside a 200.
  if (res && typeof res === 'object' && res.success === false) {
    console.error(`[viasocket] ${key} answered success:false:`, JSON.stringify(res).slice(0, 500))
    throw new UserError(friendly(app, res.message || res.error || JSON.stringify(res)))
  }
  if (res && typeof res === 'object' && res.message === 'Flow Queued') {
    throw new UserError(`The ${APPS[app].name} connection needs to be set up again. Reconnect ${APPS[app].name} in Settings.`)
  }
  return res
}

/** Picker options for the fields the product shows. Allow-listed: the browser can only ask for these. */
const PICKERS = {
  spreadsheet: ['google-sheets', 'Get_Rows_From_Range', 'v17', 'spreadsheet_Id'],
  tab: ['google-sheets', 'Get_Rows_From_Range', 'v17', 'grid_Id'],
  slackChannel: ['slack', 'Send_Message', 'v110', 'destination.channel_id'],
  gmailLabel: ['gmail', 'New_Email_Arrives', 'v13', 'searchFields.label'],
  document: ['google-docs', 'Get_Document_Content', 'v12', 'document_id']
}
export async function listPicker(kind, { search, paginate, spreadsheetId } = {}) {
  const p = PICKERS[kind]
  if (!p) throw new UserError('Unknown list.')
  const [app, action, version, fieldKey] = p
  const conn = getConnection(app)
  if (!conn) throw new UserError(`Connect ${APPS[app].name} in Settings first.`)
  const existingFields = kind === 'tab' ? { spreadsheet_Id: spreadsheetId } : {}
  try {
    const r = await orgUser().listOptions(app, action, { fieldKey, authId: conn.auth_id, version, existingFields, search: search || undefined, paginate })
    return { options: r.options || [], hasMore: !!r.hasMore, paginate: r.paginate ?? null, message: r.message || null }
  } catch (e) {
    console.error('[viasocket] listOptions failed:', e?.status, String(e?.message || e).slice(0, 300))
    throw new UserError(friendly(app, e), e)
  }
}
