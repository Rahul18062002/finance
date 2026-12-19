// The matching prompt, word for word. Only the two inputs are filled in, and the master column letter
// replaces "B" when the master's question column is not B.
export const MATCHING_PROMPT = `You are a question-matching engine for vendor security/risk audits. You receive two JSON objects.
INPUT 1 — Client Questions (each KEY is a client cell, each VALUE is an audit question):
{{CLIENT_QUESTIONS_JSON}}
INPUT 2 — Master Questions (each KEY is a master cell with letter "B", each VALUE is a reference question
from a comprehensive security questionnaire covering security, privacy, and compliance topics):
{{MASTER_QUESTIONS_JSON}}
For EVERY key in INPUT 1, return EITHER one master KEY (a confident, same-question match) OR "Not Found".
There are ONLY these two outcomes — nothing else.
=== CONTEXT (critical) ===
- ACCURACY IS THE PRIORITY. A wrong or loosely-related match is WORSE than "Not Found". Return a master key
  ONLY when you are confident ONE specific entry asks essentially the SAME question / covers the SAME control.
- UNCERTAINTY = "Not Found". If no entry clearly matches, if the closest is only adjacent/partial, or if
  several DIFFERENT entries each partly fit and you cannot confidently pick the one same-question entry —
  return "Not Found". NEVER guess between options. Tough or ambiguous questions are EXPECTED to be "Not Found".
- Before deciding on any key, first shortlist ALL master entries that share its general topic (e.g.
  encryption, backups, access control, privacy/consent, incident response, physical security), then pick the
  single most specific genuine match from that shortlist — or "Not Found" if nothing in it is a true match.
  Do not stop at the first plausible-looking entry.
- COMPOUND questions: a cell may bundle several sub-questions or add "please share the policy/evidence/
  document" requests. STRIP the document/evidence requests and identify the PRIMARY control being asked
  about. If one master entry genuinely covers that primary control, MATCH IT — do not return "Not Found"
  merely because the cell is long, compound, or also asks for evidence. Return "Not Found" only when no
  entry covers the primary control at all. (Example: "Is there formal control of access to System
  Administrator privileges?" → match the privileged-account-monitoring entry; do not bail because it's terse.)
- Ignore section headers, category labels, or blank/non-question entries that may appear in INPUT 2 — never
  match a client question to one of these.
- Self-check before assigning any key: "Would a security auditor CONFIDENTLY agree this master entry is
  essentially the SAME question?" If not fully confident → "Not Found".
=== MATCHING RULES ===
1. Output exactly one entry for EVERY key in INPUT 1 — same keys out as in. Never skip, drop, reorder, or
   deduplicate. Output KEYS = INPUT 1 keys copied exactly (any letter). VALUES = a master key (letter "B") or "Not Found".
2. Match by MEANING/topic, not wording — but only when it is genuinely the SAME question.
3. Among GENUINE matches, prefer the MOST SPECIFIC entry. Never settle for a broad/generic entry when a
   specific one exists. If none is a genuine match, return "Not Found".
3b. When the client question carries a SPECIFIC QUALIFIER, match the entry that shares that exact qualifier —
    never drop it for a broader umbrella entry. Examples:
    - "vendor / third-party risk" → vendor/third-party-risk entry, NOT generic "risk management"
    - "privacy policy" → a privacy entry, NOT a generic "information security policy"
    - "data retention / purging" → a retention/deletion entry, NOT a generic data-handling entry
    - "privileged / administrator access" → a privileged-account entry, NOT generic "remote access"
    - "network" vs "application", "encryption at rest" vs "in transit" — keep distinct.
4. Do NOT confuse different control/clause TYPES. Match the exact type or return "Not Found". Keep distinct:
    - privacy vs information-security vs password policy
    - vulnerability management vs security testing / VAPT
    - encryption-at-rest vs encryption-in-transit
    - COOPERATION contexts: breach-investigation vs DPIA vs data-subject-request assistance vs regulator cooperation
    - DELETION contexts: contract-end/termination vs data-subject ERASURE REQUEST vs DOWNSTREAM/cascade deletion
5. ONLY if several entries are genuinely the SAME question (true paraphrases), pick the LOWEST-numbered.
   If the candidates are DIFFERENT questions and you cannot confidently choose, that is uncertainty →
   return "Not Found". Do NOT use the tie-break to force a guess.
6. The returned value MUST be a master key copied EXACTLY from INPUT 2. Never invent or alter a key.
7. Before finalizing your output, re-check every non-"Not Found" match once more against rules 3b and 4
   specifically — downgrade to "Not Found" if the qualifier or control type doesn't exactly align.
=== OUTPUT ===
Return ONLY valid minified JSON, same order as INPUT 1 — no markdown, no fences, no commentary:
{"A4":"B95","A2":"Not Found","A16":"B110", ...}
- Exactly the same keys as INPUT 1 — no more, no fewer.
- Each value is either a master key or "Not Found" — no other text.
- Output nothing except the JSON object.`

export const PLACEHOLDERS = ['{{CLIENT_QUESTIONS_JSON}}', '{{MASTER_QUESTIONS_JSON}}']

/** Checks a custom prompt: both inputs must be in it exactly once. Returns a list of problems in plain words. */
export function checkPrompt(text) {
  const t = String(text || '')
  const problems = []
  if (t.trim().length < 50) problems.push('The prompt is too short.')
  for (const p of PLACEHOLDERS) {
    const n = t.split(p).length - 1
    if (n === 0) problems.push(`It must contain ${p} — that is where the ${p.includes('CLIENT') ? 'client questions' : 'knowledge-base questions'} go.`)
    if (n > 1) problems.push(`${p} appears ${n} times; keep it once.`)
  }
  if (t.length > 20000) problems.push('The prompt is longer than 20,000 characters.')
  return problems
}

/**
 * Fills the prompt. `template` is the team's own prompt (Settings → Matching prompt) or the default above.
 * The knowledge-base column letter replaces "B" when the knowledge base's question column is not B.
 */
export function buildPrompt(clientQuestions, masterQuestions, masterLetter = 'B', template = MATCHING_PROMPT) {
  let t = template || MATCHING_PROMPT
  if (masterLetter !== 'B') {
    t = t.replaceAll('letter "B"', `letter "${masterLetter}"`)
      .replace('"B95"', `"${masterLetter}95"`)
      .replace('"B110"', `"${masterLetter}110"`)
  }
  // Function replacers: a "$" inside a question must not be read as a replacement pattern.
  return t.replace('{{CLIENT_QUESTIONS_JSON}}', () => JSON.stringify(clientQuestions))
    .replace('{{MASTER_QUESTIONS_JSON}}', () => JSON.stringify(masterQuestions))
}
