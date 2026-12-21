import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

const values = new Map()

function readStore() {
  const path = process.env.DSH_CONNECTOR_HUB_E2E_KEYCHAIN_STORE
  if (!path) return values
  if (!existsSync(path)) return new Map()
  return new Map(Object.entries(JSON.parse(readFileSync(path, 'utf8'))))
}

function writeStore(next) {
  const path = process.env.DSH_CONNECTOR_HUB_E2E_KEYCHAIN_STORE
  if (!path) return
  writeFileSync(path, JSON.stringify(Object.fromEntries(next)), { encoding: 'utf8', mode: 0o600 })
}

/** Test-only keyring replacement. The audit journal never contains passwords. */
export class Entry {
  constructor(service, account) {
    this.service = service
    this.account = account
    this.key = `${service}\0${account}`
  }

  setPassword(password) {
    const rawLimit = process.env.DSH_CONNECTOR_HUB_E2E_KEYCHAIN_MAX_BYTES
    const maxBytes = rawLimit ? Number(rawLimit) : null
    if (maxBytes !== null && Number.isFinite(maxBytes) && maxBytes > 0) {
      const utf16Bytes = password.length * 2
      const utf8Bytes = Buffer.byteLength(password, 'utf8')
      if (utf16Bytes > maxBytes || utf8Bytes > maxBytes) {
        throw new Error(`Windows ERROR_BAD_LENGTH (1783): The stub received bad data`)
      }
    }
    const store = readStore()
    store.set(this.key, password)
    writeStore(store)
    this.audit('set')
  }

  getPassword() {
    return readStore().get(this.key) ?? null
  }

  deleteCredential() {
    const store = readStore()
    const deleted = store.delete(this.key)
    writeStore(store)
    this.audit(`delete ${deleted}`)
    return deleted
  }

  audit(operation) {
    const path = process.env.DSH_CONNECTOR_HUB_E2E_KEYCHAIN_JOURNAL
    if (path) appendFileSync(path, `${operation} ${this.service} ${this.account}\n`, 'utf8')
  }
}
