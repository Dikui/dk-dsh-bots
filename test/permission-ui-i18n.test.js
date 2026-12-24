// Cross-locale coverage for the UI keys introduced by the permission v1 work
// (allowlist, sharing rules, access cards) across every locale file, without needing
// any host harness package.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ZH } from '../src/client/locales/zh.js'
import { convertDict } from '../src/client/locales/zh-tw.js'
import { JA } from '../src/client/locales/ja.js'
import { KO } from '../src/client/locales/ko.js'
import { ES } from '../src/client/locales/es.js'
import { FR } from '../src/client/locales/fr.js'
import { DE } from '../src/client/locales/de.js'

const PACKS = { zh: ZH, 'zh-TW': convertDict(ZH), ja: JA, ko: KO, es: ES, fr: FR, de: DE }

const KEYS = [
  'Provider', 'Receiver', 'Data kind', 'Resource', 'Actions',
  'Sharing rules', 'New rule', 'Save rule', 'Edit rule', 'Revoke rule', 'Revoked rules',
  'Invalid sharing rules response.', 'No sharing rules yet.', 'Sharing rules are not available on this Bot host.',
  'Nothing changed.', 'Choose a Bot', 'Choose a kind', 'Provider (shares from)', 'Receiver (receives)',
  'This edit changes: {fields}',
  'Approve {name}', 'Approve {count}', 'Approve selected', 'Reject all', 'Reject {count}', 'Reject all',
  'Some permissions approved', 'Partially approved', 'Request expired', 'Expired', 'Request again', 'Reopening…',
  'The request could not be reopened.', 'This card cannot be approved',
  'This older card changes the whole permission configuration and cannot be approved. The Bot needs to request each specific permission instead.',
  'Permissions requested for {name}',
  'Choose what to approve. Approved items stay active until you revoke them; rejected items are not asked again automatically.',
  'This source cannot be verified right now, so it cannot be approved.',
  'Cannot be shared with every Bot', 'Usable by every Bot', 'Only Bots you approve individually can use it',
  'Allow all Bots to use {name}', 'Confirm sharing with every Bot', 'Allow for every Bot', 'From team allowlist',
  'Turning this on lets every Bot use {name}, including Bots created later. Each Bot’s own restrictions and personal blocks still apply. Turning it off later does not remove individual grants.',
  '{bot} still uses legacy DSH rules. Saving converts it to an explicit DSH selection list that starts empty: only the items you switch on are granted. Previously inherited items are not carried over. Hard limits and required items are unaffected.',
  'This Bot still uses legacy DSH rules. Saving converts it to an explicit DSH selection list that starts empty: only the items you switch on are granted. Previously inherited items are not carried over. Hard limits and required items are unaffected.',
  'DSH legacy note: for a Bot still using legacy DSH rules, the first change to a DSH item asks for confirmation, then creates an empty explicit selection list. Only items you switch on are granted. Hard limits and required items are unaffected.',
]

test('permission v1 UI keys are translated in every supported locale', () => {
  const missing = []
  for (const [locale, pack] of Object.entries(PACKS)) {
    for (const key of KEYS) {
      const value = pack?.[key]
      if (typeof value !== 'string' || value.trim() === '') missing.push(`${locale}: ${key}`)
    }
  }
  assert.deepEqual(missing, [])
})

test('permission v1 UI strings preserve their interpolation placeholders in every locale', () => {
  const bad = []
  for (const [locale, pack] of Object.entries(PACKS)) {
    for (const key of KEYS) {
      const before = (key.match(/\{[a-z]+\}/g) ?? []).sort()
      const after = (String(pack?.[key] ?? '').match(/\{[a-z]+\}/g) ?? []).sort()
      if (before.join(',') !== after.join(',')) bad.push(`${locale}: ${key}`)
    }
  }
  assert.deepEqual(bad, [])
})
