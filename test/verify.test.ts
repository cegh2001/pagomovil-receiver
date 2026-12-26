import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { verifyRoutes } from '../src/routes/verify.ts'

const schemaSql = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
const migrationSql = readFileSync(
  new URL('../migrations/0001_add_claim_id.sql', import.meta.url),
  'utf8'
)

const LEGACY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pagos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bank TEXT NOT NULL,
    amount_bs REAL NOT NULL,
    raw_amount TEXT NOT NULL,
    phone_number TEXT NOT NULL,
    phone_prefix TEXT,
    phone_last_digits TEXT,
    reference TEXT,
    date TEXT NOT NULL,
    time TEXT,
    raw_title TEXT,
    raw_body TEXT,
    received_at INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    used_at TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_pagos_reference ON pagos(reference);
CREATE INDEX IF NOT EXISTS idx_pagos_phone_amount ON pagos(phone_last_digits, amount_bs, used);
`

type HookFn = (sql: string, params: unknown[], db: DatabaseSync) => void

function createD1Shim(sqlite: DatabaseSync, options?: { beforeRun?: HookFn }) {
  return {
    prepare(sql: string) {
      let boundParams: unknown[] = []
      const statement = {
        bind(...params: unknown[]) {
          boundParams = params
          return statement
        },
        async first<T>() {
          const stmt = sqlite.prepare(sql)
          const row = stmt.get(...(boundParams as any[]))
          return (row ?? null) as T | null
        },
        async all<T>() {
          const stmt = sqlite.prepare(sql)
          const results = stmt.all(...(boundParams as any[]))
          return { results: results as T[], success: true, meta: {} }
        },
        async run() {
          if (options?.beforeRun) {
            options.beforeRun(sql, boundParams, sqlite)
          }
          const stmt = sqlite.prepare(sql)
          const info = stmt.run(...(boundParams as any[]))
          return {
            success: true,
            meta: {
              changes: Number(info.changes),
              last_row_id: Number(info.lastInsertRowid)
            }
          }
        }
      }
      return statement
    }
  }
}

function createTestApp(
  options?: { legacy?: boolean; beforeRun?: HookFn }
) {
  const db = new DatabaseSync(':memory:')
  db.exec(options?.legacy ? LEGACY_SCHEMA_SQL : schemaSql)
  const d1 = createD1Shim(db, { beforeRun: options?.beforeRun })
  const app = new Hono()
  app.route('/api/pagos', verifyRoutes)

  const request = (
    path: string,
    body: unknown,
    headers?: Record<string, string>
  ) =>
    app.request(
      path,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(headers ?? {})
        },
        body: typeof body === 'string' ? body : JSON.stringify(body)
      },
      { DB: d1 }
    )

  const insertPago = (row: {
    bank?: string
    amount_bs: number
    raw_amount?: string
    phone_number?: string
    phone_prefix?: string | null
    phone_last_digits?: string | null
    reference?: string | null
    date?: string
    time?: string | null
    received_at?: number
    used?: number
  }) => {
    const res = db
      .prepare(
        `INSERT INTO pagos (
          bank, amount_bs, raw_amount, phone_number, phone_prefix,
          phone_last_digits, reference, date, time, raw_title, raw_body,
          received_at, used
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.bank ?? 'BDV',
        row.amount_bs,
        row.raw_amount ?? String(row.amount_bs),
        row.phone_number ?? '0412-9897838',
        row.phone_prefix ?? '0412',
        row.phone_last_digits ?? '7838',
        row.reference === undefined ? '014188014188' : row.reference,
        row.date ?? '25-12-26',
        row.time ?? '21:54',
        'PagomovilBDV recibido',
        `body-${Math.random()}`,
        row.received_at ?? Date.now(),
        row.used ?? 0
      )
    return Number(res.lastInsertRowid)
  }

  return { db, request, insertPago }
}

describe('verifyRoutes', () => {
  it('matches production BDV suffix scenario', async () => {
    const { db, request, insertPago } = createTestApp()
    const id = insertPago({
      bank: 'BDV',
      amount_bs: 2847.67,
      raw_amount: '2.847,67',
      phone_number: '0412-9897838',
      phone_prefix: '0412',
      phone_last_digits: '7838',
      reference: '014188014188',
      date: '25-12-26',
      time: '21:54',
      received_at: 1798250063140
    })

    const res = await request('/api/pagos/verificar', {
      referencia: '88014188',
      telefono: '04129897838',
      montoEsperado: 2847.67,
      banco: 'BDV'
    })

    assert.equal(res.status, 200)
    const json = await res.json()
    assert.equal(json.verificado, true)
    assert.equal(json.metodo_coincidencia, 'referencia')
    assert.equal(json.pago.id, id)
    assert.equal(json.pago.reference, '014188014188')
    assert.equal(json.idempotente, undefined)

    const stored = db.prepare('SELECT used FROM pagos WHERE id = ?').get(id) as { used: number }
    assert.equal(stored.used, 1)
    db.close()
  })

  it('does not let a newer row with same suffix and different amount shadow an older match', async () => {
    const { db, request, insertPago } = createTestApp()
    const olderId = insertPago({
      amount_bs: 2847.67,
      reference: '014188014188',
      phone_last_digits: '7838',
      received_at: 1000
    })
    const newerId = insertPago({
      amount_bs: 500.0,
      reference: '999988014188',
      phone_last_digits: '1111',
      received_at: 2000
    })

    const res = await request('/api/pagos/verificar', {
      referencia: '88014188',
      montoEsperado: 2847.67
    })

    assert.equal(res.status, 200)
    const json = await res.json()
    assert.equal(json.verificado, true)
    assert.equal(json.metodo_coincidencia, 'referencia')
    assert.equal(json.pago.id, olderId)

    const newerRow = db.prepare('SELECT used FROM pagos WHERE id = ?').get(newerId) as { used: number }
    assert.equal(newerRow.used, 0)
    db.close()
  })

  it('prefers matching phone_last_digits on suffix and amount collision', async () => {
    const { db, request, insertPago } = createTestApp()
    const matchingPhoneId = insertPago({
      amount_bs: 2847.67,
      reference: '014188014188',
      phone_number: '0412-9897838',
      phone_last_digits: '7838',
      received_at: 1000
    })
    const otherPhoneId = insertPago({
      amount_bs: 2847.67,
      reference: '555588014188',
      phone_number: '0414-0001111',
      phone_last_digits: '1111',
      received_at: 2000
    })

    const res = await request('/api/pagos/verificar', {
      referencia: '88014188',
      telefono: '04129897838',
      montoEsperado: 2847.67
    })

    assert.equal(res.status, 200)
    const json = await res.json()
    assert.equal(json.pago.id, matchingPhoneId)

    const otherRow = db.prepare('SELECT used FROM pagos WHERE id = ?').get(otherPhoneId) as { used: number }
    assert.equal(otherRow.used, 0)
    db.close()
  })

  it('handles leading-zero padding mismatch without over-stripping short refs', async () => {
    const { db, request, insertPago } = createTestApp()
    const id = insertPago({
      amount_bs: 150.0,
      reference: '88014188',
      received_at: 1000
    })
    insertPago({
      amount_bs: 150.0,
      reference: '9912',
      phone_last_digits: '9999',
      received_at: 2000
    })

    // 000088014188 should match stored 88014188 via stripped suffix
    const okRes = await request('/api/pagos/verificar', {
      referencia: '000088014188',
      montoEsperado: 150.0
    })
    assert.equal(okRes.status, 200)
    const okJson = await okRes.json()
    assert.equal(okJson.pago.id, id)

    // 0012 must NOT strip to '12' and accidentally match '9912'
    const noRes = await request('/api/pagos/verificar', {
      referencia: '0012',
      montoEsperado: 150.0
    })
    assert.equal(noRes.status, 404)
    db.close()
  })

  it('escapes SQL LIKE wildcards in referencia and fallback fecha', async () => {
    const { db, request, insertPago } = createTestApp()
    insertPago({
      amount_bs: 2847.67,
      reference: '014188014188',
      date: '25-12-26'
    })

    const pctRes = await request('/api/pagos/verificar', {
      referencia: '%%%%',
      montoEsperado: 2847.67
    })
    assert.equal(pctRes.status, 404)

    const underRes = await request('/api/pagos/verificar', {
      referencia: '____',
      montoEsperado: 2847.67
    })
    assert.equal(underRes.status, 404)

    const fechaWildcardRes = await request('/api/pagos/verificar', {
      referencia: '88014188',
      montoEsperado: 2847.67,
      fecha: '%%%'
    })
    assert.equal(fechaWildcardRes.status, 404)
    db.close()
  })

  it('parses VE and US formatted amounts and rejects zero or negative values', async () => {
    const { db, request, insertPago } = createTestApp()
    const id1 = insertPago({
      amount_bs: 2847.67,
      reference: '11112222',
      received_at: 1000
    })
    const id2 = insertPago({
      amount_bs: 2847.67,
      reference: '33334444',
      received_at: 2000
    })

    const veRes = await request('/api/pagos/verificar', {
      referencia: '11112222',
      montoEsperado: '2.847,67'
    })
    assert.equal(veRes.status, 200)
    assert.equal((await veRes.json()).pago.id, id1)

    const usRes = await request('/api/pagos/verificar', {
      referencia: '33334444',
      montoEsperado: '2,847.67'
    })
    assert.equal(usRes.status, 200)
    assert.equal((await usRes.json()).pago.id, id2)

    const zeroRes = await request('/api/pagos/verificar', {
      referencia: '11112222',
      montoEsperado: 0
    })
    assert.equal(zeroRes.status, 400)

    const negRes = await request('/api/pagos/verificar', {
      referencia: '11112222',
      montoEsperado: -5
    })
    assert.equal(negRes.status, 400)
    db.close()
  })

  it('supports idempotent claimId via body and Idempotency-Key header, rejects distinct claimId, and returns 409 on mismatch', async () => {
    const { db, request, insertPago } = createTestApp()
    const id = insertPago({
      amount_bs: 2847.67,
      reference: '014188014188',
      phone_last_digits: '7838'
    })

    const first = await request('/api/pagos/verificar', {
      referencia: '88014188',
      telefono: '04129897838',
      montoEsperado: 2847.67,
      claimId: 'arepafit-pay-1'
    })
    assert.equal(first.status, 200)
    const firstJson = await first.json()
    assert.equal(firstJson.verificado, true)
    assert.equal(firstJson.idempotente, undefined)
    assert.equal(firstJson.pago.id, id)

    // Replay with body claimId
    const replayBody = await request('/api/pagos/verificar', {
      referencia: '88014188',
      telefono: '04129897838',
      montoEsperado: 2847.67,
      claimId: 'arepafit-pay-1'
    })
    assert.equal(replayBody.status, 200)
    const replayBodyJson = await replayBody.json()
    assert.equal(replayBodyJson.verificado, true)
    assert.equal(replayBodyJson.idempotente, true)
    assert.equal(replayBodyJson.pago.id, id)

    // Replay with Idempotency-Key header
    const replayHeader = await request(
      '/api/pagos/verificar',
      {
        referencia: '88014188',
        montoEsperado: 2847.67
      },
      { 'Idempotency-Key': 'arepafit-pay-1' }
    )
    assert.equal(replayHeader.status, 200)
    const replayHeaderJson = await replayHeader.json()
    assert.equal(replayHeaderJson.idempotente, true)
    assert.equal(replayHeaderJson.pago.id, id)

    // Different claimId must get 404
    const otherClaim = await request('/api/pagos/verificar', {
      referencia: '88014188',
      montoEsperado: 2847.67,
      claimId: 'arepafit-pay-2'
    })
    assert.equal(otherClaim.status, 404)

    // Reusing claimId with different criteria must get 409
    const conflict = await request('/api/pagos/verificar', {
      referencia: '99999999',
      montoEsperado: 100.0,
      claimId: 'arepafit-pay-1'
    })
    assert.equal(conflict.status, 409)
    db.close()
  })

  it('prevents double-spend race when another caller wins between SELECT and UPDATE', async () => {
    let injected = false
    const { db, request, insertPago } = createTestApp({
      beforeRun(sql, params, sqlite) {
        if (!injected && sql.includes('UPDATE pagos')) {
          injected = true
          const id = params[params.length - 1] as number
          sqlite
            .prepare(`UPDATE pagos SET used = 1, claim_id = 'other-caller', match_method = 'referencia' WHERE id = ?`)
            .run(id)
        }
      }
    })
    insertPago({ amount_bs: 2847.67, reference: '014188014188' })

    const res = await request('/api/pagos/verificar', {
      referencia: '88014188',
      montoEsperado: 2847.67,
      claimId: 'my-claim'
    })
    assert.equal(res.status, 404)
    db.close()
  })

  it('recovers idempotently when a concurrent caller claimed with the same claimId', async () => {
    let injected = false
    const { db, request, insertPago } = createTestApp({
      beforeRun(sql, params, sqlite) {
        if (!injected && sql.includes('UPDATE pagos')) {
          injected = true
          const id = params[params.length - 1] as number
          sqlite
            .prepare(`UPDATE pagos SET used = 1, claim_id = 'shared-claim', match_method = 'referencia' WHERE id = ?`)
            .run(id)
        }
      }
    })
    const id = insertPago({ amount_bs: 2847.67, reference: '014188014188' })

    const res = await request('/api/pagos/verificar', {
      referencia: '88014188',
      montoEsperado: 2847.67,
      claimId: 'shared-claim'
    })
    assert.equal(res.status, 200)
    const json = await res.json()
    assert.equal(json.verificado, true)
    assert.equal(json.idempotente, true)
    assert.equal(json.pago.id, id)
    db.close()
  })

  it('recovers on UNIQUE claim_id race against a second identical payment without burning the second row', async () => {
    let firstId = 0
    let secondId = 0
    let injected = false

    const { db, request, insertPago } = createTestApp({
      beforeRun(sql, _params, sqlite) {
        if (!injected && sql.includes('UPDATE pagos')) {
          injected = true
          sqlite
            .prepare(`UPDATE pagos SET used = 1, claim_id = 'race-claim', match_method = 'referencia' WHERE id = ?`)
            .run(firstId)
        }
      }
    })

    firstId = insertPago({
      amount_bs: 2847.67,
      reference: '111188014188',
      received_at: 1000
    })
    secondId = insertPago({
      amount_bs: 2847.67,
      reference: '222288014188',
      received_at: 2000
    })

    const res = await request('/api/pagos/verificar', {
      referencia: '88014188',
      montoEsperado: 2847.67,
      claimId: 'race-claim'
    })
    assert.equal(res.status, 200)
    const json = await res.json()
    assert.equal(json.verificado, true)
    assert.equal(json.idempotente, true)
    assert.equal(json.pago.id, firstId)

    const secondRow = db.prepare('SELECT used, claim_id FROM pagos WHERE id = ?').get(secondId) as {
      used: number
      claim_id: string | null
    }
    assert.equal(secondRow.used, 0)
    assert.equal(secondRow.claim_id, null)
    db.close()
  })

  it('falls back to telefono_monto when reference is null and supports idempotent replay', async () => {
    const { db, request, insertPago } = createTestApp()
    const id = insertPago({
      bank: 'BANCAMIGA',
      amount_bs: 1200.5,
      reference: null,
      phone_number: '0414-5551234',
      phone_last_digits: '1234'
    })

    const first = await request('/api/pagos/verificar', {
      referencia: '999999',
      telefono: '04145551234',
      montoEsperado: 1200.5,
      banco: 'BANCAMIGA',
      claimId: 'bancamiga-1'
    })
    assert.equal(first.status, 200)
    const firstJson = await first.json()
    assert.equal(firstJson.metodo_coincidencia, 'telefono_monto')
    assert.equal(firstJson.pago.id, id)

    const replay = await request('/api/pagos/verificar', {
      telefonoUltimos4: '1234',
      montoEsperado: 1200.5,
      banco: 'BANCAMIGA',
      claimId: 'bancamiga-1'
    })
    assert.equal(replay.status, 200)
    const replayJson = await replay.json()
    assert.equal(replayJson.idempotente, true)
    assert.equal(replayJson.metodo_coincidencia, 'telefono_monto')
    assert.equal(replayJson.pago.id, id)
    db.close()
  })

  it('stays backward compatible on legacy schema without claim_id and migrates cleanly', async () => {
    const { db, request, insertPago } = createTestApp({ legacy: true })
    const id1 = insertPago({ amount_bs: 100, reference: '11110001' })
    const id2 = insertPago({ amount_bs: 200, reference: '22220002' })

    // Without claimId: succeeds on legacy schema
    const legacyOk = await request('/api/pagos/verificar', {
      referencia: '0001',
      montoEsperado: 100
    })
    assert.equal(legacyOk.status, 200)
    assert.equal((await legacyOk.json()).pago.id, id1)

    // With claimId before migration: returns clear 500 error
    const legacyClaimErr = await request('/api/pagos/verificar', {
      referencia: '0002',
      montoEsperado: 200,
      claimId: 'mig-claim-1'
    })
    assert.equal(legacyClaimErr.status, 500)
    const errJson = await legacyClaimErr.json()
    assert.match(errJson.motivo, /0001_add_claim_id\.sql/)

    // Apply migration and retry with claimId
    db.exec(migrationSql)
    const postMigOk = await request('/api/pagos/verificar', {
      referencia: '0002',
      montoEsperado: 200,
      claimId: 'mig-claim-1'
    })
    assert.equal(postMigOk.status, 200)
    assert.equal((await postMigOk.json()).pago.id, id2)
    db.close()
  })

  it('keeps /consultar read-only and supports optional amount and claimId lookup', async () => {
    const { db, request, insertPago } = createTestApp()
    const olderId = insertPago({
      amount_bs: 2847.67,
      reference: '014188014188',
      phone_number: '0412-9897838',
      phone_last_digits: '7838',
      received_at: 1000
    })
    insertPago({
      amount_bs: 500.0,
      reference: '999988014188',
      phone_number: '0414-0001111',
      phone_last_digits: '1111',
      received_at: 2000
    })

    // Query with montoEsperado finds the matching row without marking it used
    const byRefAndAmount = await request('/api/pagos/consultar', {
      referencia: '88014188',
      montoEsperado: 2847.67
    })
    assert.equal(byRefAndAmount.status, 200)
    const consultJson = await byRefAndAmount.json()
    assert.equal(consultJson.encontrado, true)
    assert.equal(consultJson.usado, false)
    assert.equal(consultJson.pago.id, olderId)
    assert.equal(consultJson.pago.phone_number, '0412-9897838')

    const stillUnused = db.prepare('SELECT used FROM pagos WHERE id = ?').get(olderId) as { used: number }
    assert.equal(stillUnused.used, 0)

    // Claim the payment, then consult by claimId
    const claimRes = await request('/api/pagos/verificar', {
      referencia: '88014188',
      montoEsperado: 2847.67,
      claimId: 'consult-claim-1'
    })
    assert.equal(claimRes.status, 200)

    const byClaim = await request('/api/pagos/consultar', {
      claimId: 'consult-claim-1'
    })
    assert.equal(byClaim.status, 200)
    const byClaimJson = await byClaim.json()
    assert.equal(byClaimJson.encontrado, true)
    assert.equal(byClaimJson.usado, true)
    assert.equal(byClaimJson.pago.id, olderId)
    assert.equal(byClaimJson.pago.claim_id, 'consult-claim-1')
    db.close()
  })

  it('supports snake_case claim_id matching ArepaFit payload in /verificar and /consultar', async () => {
    const { db, request, insertPago } = createTestApp()
    const id = insertPago({
      bank: 'BDV',
      amount_bs: 2847.67,
      phone_number: '0412-9897838',
      phone_last_digits: '7838',
      reference: '014188014188'
    })

    const first = await request('/api/pagos/verificar', {
      claim_id: 'arepafit-uuid-123',
      referencia: '88014188',
      telefono: '04129897838',
      montoEsperado: 2847.67,
      banco: 'BDV'
    })
    assert.equal(first.status, 200)
    const firstJson = await first.json()
    assert.equal(firstJson.verificado, true)
    assert.equal(firstJson.pago.id, id)

    const replay = await request('/api/pagos/verificar', {
      claim_id: 'arepafit-uuid-123',
      referencia: '88014188',
      telefono: '04129897838',
      montoEsperado: 2847.67,
      banco: 'BDV'
    })
    assert.equal(replay.status, 200)
    const replayJson = await replay.json()
    assert.equal(replayJson.verificado, true)
    assert.equal(replayJson.idempotente, true)
    assert.equal(replayJson.pago.id, id)

    const consult = await request('/api/pagos/consultar', {
      claim_id: 'arepafit-uuid-123'
    })
    assert.equal(consult.status, 200)
    const consultJson = await consult.json()
    assert.equal(consultJson.encontrado, true)
    assert.equal(consultJson.usado, true)
    assert.equal(consultJson.pago.id, id)
    assert.equal(consultJson.pago.claim_id, 'arepafit-uuid-123')
    db.close()
  })

  it('supports dry_run: true via reference without consuming the payment, then allows real claim', async () => {
    const { db, request, insertPago } = createTestApp()
    const id = insertPago({
      bank: 'BDV',
      amount_bs: 2847.67,
      phone_number: '0412-9897838',
      phone_last_digits: '7838',
      reference: '014188014188'
    })

    const dryRes = await request('/api/pagos/verificar', {
      referencia: '88014188',
      telefono: '04129897838',
      montoEsperado: 2847.67,
      banco: 'BDV',
      dry_run: true
    })
    assert.equal(dryRes.status, 200)
    const dryJson = await dryRes.json()
    assert.equal(dryJson.verificado, true)
    assert.equal(dryJson.dry_run, true)
    assert.equal(dryJson.metodo_coincidencia, 'referencia')
    assert.equal(dryJson.pago.id, id)

    const afterDry = db.prepare('SELECT used, used_at, claim_id FROM pagos WHERE id = ?').get(id) as {
      used: number
      used_at: string | null
      claim_id: string | null
    }
    assert.equal(afterDry.used, 0)
    assert.equal(afterDry.used_at, null)
    assert.equal(afterDry.claim_id, null)

    const realRes = await request('/api/pagos/verificar', {
      referencia: '88014188',
      telefono: '04129897838',
      montoEsperado: 2847.67,
      banco: 'BDV',
      claim_id: 've-sub-1'
    })
    assert.equal(realRes.status, 200)
    const realJson = await realRes.json()
    assert.equal(realJson.verificado, true)
    assert.equal(realJson.dry_run, undefined)
    assert.equal(realJson.pago.id, id)

    const afterReal = db.prepare('SELECT used, claim_id FROM pagos WHERE id = ?').get(id) as {
      used: number
      claim_id: string | null
    }
    assert.equal(afterReal.used, 1)
    assert.equal(afterReal.claim_id, 've-sub-1')
    db.close()
  })

  it('supports dry_run: true via phone-only fallback and returns 404 once used', async () => {
    const { db, request, insertPago } = createTestApp()
    const id = insertPago({
      bank: 'BANCAMIGA',
      amount_bs: 1500.0,
      reference: null,
      phone_number: '0414-5551234',
      phone_last_digits: '1234'
    })

    const dryRes = await request('/api/pagos/verificar', {
      telefono: '04145551234',
      montoEsperado: 1500.0,
      banco: 'BANCAMIGA',
      dry_run: true
    })
    assert.equal(dryRes.status, 200)
    const dryJson = await dryRes.json()
    assert.equal(dryJson.verificado, true)
    assert.equal(dryJson.dry_run, true)
    assert.equal(dryJson.metodo_coincidencia, 'telefono_monto')
    assert.equal(dryJson.pago.id, id)

    const stored = db.prepare('SELECT used FROM pagos WHERE id = ?').get(id) as { used: number }
    assert.equal(stored.used, 0)

    const claimRes = await request('/api/pagos/verificar', {
      telefono: '04145551234',
      montoEsperado: 1500.0,
      banco: 'BANCAMIGA',
      claim_id: 've-sub-2'
    })
    assert.equal(claimRes.status, 200)

    const dryAfterUsed = await request('/api/pagos/verificar', {
      telefono: '04145551234',
      montoEsperado: 1500.0,
      banco: 'BANCAMIGA',
      dry_run: true
    })
    assert.equal(dryAfterUsed.status, 404)
    db.close()
  })

  it('supports camelCase dryRun: true and consumes normally on dry_run: false', async () => {
    const { db, request, insertPago } = createTestApp()
    const id = insertPago({
      bank: 'BDV',
      amount_bs: 500.0,
      reference: '000012345678'
    })

    const dryRes = await request('/api/pagos/verificar', {
      referencia: '12345678',
      montoEsperado: 500.0,
      dryRun: true
    })
    assert.equal(dryRes.status, 200)
    const dryJson = await dryRes.json()
    assert.equal(dryJson.dry_run, true)

    const stillUnused = db.prepare('SELECT used FROM pagos WHERE id = ?').get(id) as { used: number }
    assert.equal(stillUnused.used, 0)

    const consumeRes = await request('/api/pagos/verificar', {
      referencia: '12345678',
      montoEsperado: 500.0,
      dry_run: false
    })
    assert.equal(consumeRes.status, 200)
    const consumeJson = await consumeRes.json()
    assert.equal(consumeJson.verificado, true)
    assert.equal(consumeJson.dry_run, undefined)

    const nowUsed = db.prepare('SELECT used FROM pagos WHERE id = ?').get(id) as { used: number }
    assert.equal(nowUsed.used, 1)
    db.close()
  })
})
