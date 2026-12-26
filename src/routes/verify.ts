import { Hono } from 'hono'
import type { Bindings, PagoEntity, VerifyRequest } from '../types'

export const verifyRoutes = new Hono<{ Bindings: Bindings }>()

const MIGRATION_HINT =
  'La base de datos requiere la migración migrations/0001_add_claim_id.sql para soportar claimId'

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&')
}

function parseExpectedAmount(raw: number | string | undefined | null): number | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null
  }
  let clean = String(raw).trim()
  if (!clean) return null
  if (clean.includes('.') && clean.includes(',')) {
    if (clean.lastIndexOf(',') > clean.lastIndexOf('.')) {
      // VE/EU format: 2.847,67 -> 2847.67
      clean = clean.replace(/\./g, '').replace(',', '.')
    } else {
      // US format: 2,847.67 -> 2847.67
      clean = clean.replace(/,/g, '')
    }
  } else {
    clean = clean.replace(',', '.')
  }
  const num = parseFloat(clean)
  return Number.isFinite(num) && num > 0 ? num : null
}

function buildDateVariants(fecha: string): string[] | null {
  const trimmed = fecha.trim()
  // Match YYYY-MM-DD or YYYY/MM/DD
  let m = trimmed.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/)
  let dd: string, mm: string, yyyy: string
  if (m) {
    yyyy = m[1]
    mm = m[2].padStart(2, '0')
    dd = m[3].padStart(2, '0')
  } else {
    // Match DD/MM/YYYY, DD-MM-YYYY, DD/MM/YY, DD-MM-YY
    m = trimmed.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/)
    if (!m) return null
    dd = m[1].padStart(2, '0')
    mm = m[2].padStart(2, '0')
    yyyy = m[3].length === 2 ? `20${m[3]}` : m[3]
  }
  const yy = yyyy.slice(-2)
  return Array.from(new Set([
    `${dd}/${mm}/${yyyy}`,
    `${dd}-${mm}-${yy}`,
    `${dd}-${mm}-${yyyy}`,
    `${dd}/${mm}/${yy}`,
    `${yyyy}-${mm}-${dd}`
  ]))
}

function appendDateFilter(fecha: string, params: any[]): string {
  const variants = buildDateVariants(fecha)
  if (variants && variants.length > 0) {
    params.push(...variants)
    return ` AND date IN (${variants.map(() => '?').join(', ')})`
  }
  params.push(`%${escapeLike(fecha.trim())}%`)
  return ` AND date LIKE ? ESCAPE '\\'`
}

function buildReferenceFilter(cleanRef: string, params: any[]): string {
  const stripped = cleanRef.replace(/^0+/, '')
  if (cleanRef.startsWith('0') && stripped.length >= 4 && stripped !== cleanRef) {
    params.push(`%${escapeLike(cleanRef)}`, `%${escapeLike(stripped)}`)
    return `(reference LIKE ? ESCAPE '\\' OR reference LIKE ? ESCAPE '\\')`
  }
  params.push(`%${escapeLike(cleanRef)}`)
  return `reference LIKE ? ESCAPE '\\'`
}

function extractLast4Digits(phone?: string, explicitLast4?: string): string | null {
  if (explicitLast4) {
    const trimmed = explicitLast4.trim()
    if (/^\d{4}$/.test(trimmed)) {
      return trimmed
    }
  }
  if (!phone) return null
  const digits = phone.replace(/[^0-9]/g, '')
  if (digits.length >= 4) {
    return digits.slice(-4)
  }
  return null
}

function normalizeClaimId(
  bodyClaimId?: string,
  headerClaimId?: string
): { value: string | null; invalid: boolean } {
  const raw =
    (typeof bodyClaimId === 'string' ? bodyClaimId.trim() : '') ||
    (typeof headerClaimId === 'string' ? headerClaimId.trim() : '')
  if (!raw) return { value: null, invalid: false }
  if (raw.length > 128) return { value: null, invalid: true }
  return { value: raw, invalid: false }
}

function matchesReferenceSuffix(
  storedRef: string | null | undefined,
  requestedRef: string
): boolean {
  if (!storedRef) return false
  const trimmedStored = storedRef.trim()
  if (trimmedStored.endsWith(requestedRef)) return true
  if (requestedRef.startsWith('0')) {
    const stripped = requestedRef.replace(/^0+/, '')
    if (stripped.length >= 4 && trimmedStored.endsWith(stripped)) {
      return true
    }
  }
  return false
}

function matchesDateFilter(
  storedDate: string | null | undefined,
  requestedDate: string
): boolean {
  if (!storedDate) return false
  const variants = buildDateVariants(requestedDate)
  if (variants && variants.length > 0) {
    return variants.includes(storedDate.trim())
  }
  return storedDate.includes(requestedDate.trim())
}

function matchesRequestCriteria(
  pago: PagoEntity,
  criteria: {
    expectedAmount: number
    banco?: string
    fecha?: string
    cleanRef?: string
    phoneLast4: string | null
  }
): boolean {
  if (Math.abs(Number(pago.amount_bs) - criteria.expectedAmount) > 0.01) {
    return false
  }
  if (criteria.banco && pago.bank.trim().toUpperCase() !== criteria.banco.trim().toUpperCase()) {
    return false
  }
  if (criteria.fecha && !matchesDateFilter(pago.date, criteria.fecha)) {
    return false
  }
  const refOk = Boolean(
    criteria.cleanRef &&
      criteria.cleanRef.length >= 4 &&
      matchesReferenceSuffix(pago.reference, criteria.cleanRef)
  )
  const phoneOk = Boolean(criteria.phoneLast4 && pago.phone_last_digits === criteria.phoneLast4)
  return refOk || phoneOk
}

function formatVerifiedPago(pago: PagoEntity) {
  return {
    id: pago.id,
    bank: pago.bank,
    amount_bs: pago.amount_bs,
    reference: pago.reference,
    phone_number: pago.phone_number,
    phone_last_digits: pago.phone_last_digits,
    date: pago.date,
    time: pago.time,
    received_at: pago.received_at
  }
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err ?? '')
}

function isMissingClaimColumnError(err: unknown): boolean {
  const msg = getErrorMessage(err).toLowerCase()
  return (
    msg.includes('no such column') &&
    (msg.includes('claim_id') || msg.includes('match_method'))
  )
}

function isUniqueClaimConstraintError(err: unknown): boolean {
  const msg = getErrorMessage(err).toLowerCase()
  return (msg.includes('unique') || msg.includes('constraint')) && msg.includes('claim_id')
}

function buildNotFoundResponse(
  cleanRef: string | undefined,
  phoneLast4: string | null,
  expectedAmount: number,
  fecha?: string
) {
  return {
    verificado: false,
    motivo: 'Pago no encontrado o ya fue utilizado previamente',
    criterios_evaluados: {
      referencia: cleanRef || null,
      telefonoUltimos4: phoneLast4 || null,
      montoEsperado: expectedAmount,
      fecha: fecha || null
    }
  }
}

function buildIdempotentResponse(
  existing: PagoEntity,
  cleanRef: string | undefined
) {
  const refMatch = Boolean(
    cleanRef && cleanRef.length >= 4 && matchesReferenceSuffix(existing.reference, cleanRef)
  )
  return {
    verificado: true,
    idempotente: true,
    metodo_coincidencia: existing.match_method || (refMatch ? 'referencia' : 'telefono_monto'),
    mensaje: 'Pago verificado previamente con este claimId (respuesta idempotente)',
    pago: formatVerifiedPago(existing)
  }
}

verifyRoutes.post('/verificar', async (c) => {
  let body: VerifyRequest
  try {
    body = await c.req.json<VerifyRequest>()
  } catch {
    return c.json({ verificado: false, motivo: 'JSON inválido' }, 400)
  }

  const { referencia, telefono, telefonoUltimos4, montoEsperado, fecha, banco } = body
  const isDryRun = body.dry_run === true || body.dryRun === true

  const expectedAmount = parseExpectedAmount(montoEsperado)
  if (expectedAmount === null) {
    return c.json({ verificado: false, motivo: 'montoEsperado numérico positivo es requerido' }, 400)
  }

  const bodyClaimId =
    typeof body.claimId === 'string' && body.claimId.trim()
      ? body.claimId
      : body.claim_id
  const claimIdResult = normalizeClaimId(bodyClaimId, c.req.header('Idempotency-Key'))
  if (claimIdResult.invalid) {
    return c.json({ verificado: false, motivo: 'claimId no puede exceder 128 caracteres' }, 400)
  }
  const claimId = claimIdResult.value

  const phoneLast4 = extractLast4Digits(telefono, telefonoUltimos4)
  const cleanRef = referencia?.trim()

  if ((!cleanRef || cleanRef.length < 4) && !phoneLast4) {
    return c.json({
      verificado: false,
      motivo: 'Debe proporcionar al menos "referencia" (mínimo 4 dígitos) o teléfono (mínimo 4 dígitos)'
    }, 400)
  }

  const criteria = { expectedAmount, banco, fecha, cleanRef, phoneLast4 }

  // -------------------------------------------------------------
  // PASO 0 (Idempotencia): Si viene claimId, revisar si ya fue reclamado
  // -------------------------------------------------------------
  if (claimId) {
    let existing: PagoEntity | null = null
    try {
      existing = await c.env.DB.prepare(
        `SELECT * FROM pagos WHERE claim_id = ? LIMIT 1`
      ).bind(claimId).first<PagoEntity>()
    } catch (err) {
      if (isMissingClaimColumnError(err)) {
        return c.json({ verificado: false, motivo: MIGRATION_HINT }, 500)
      }
      throw err
    }

    if (existing) {
      if (matchesRequestCriteria(existing, criteria)) {
        return c.json(buildIdempotentResponse(existing, cleanRef))
      }
      return c.json({
        verificado: false,
        motivo: 'El claimId ya fue utilizado para un pago diferente'
      }, 409)
    }
  }

  let pago: PagoEntity | null = null
  let matchMethod: 'referencia' | 'telefono_monto' | null = null

  // -------------------------------------------------------------
  // PASO 1 (Prioridad Alta): Buscar por Sufijo de Referencia + Monto (e.g. BDV)
  // -------------------------------------------------------------
  if (cleanRef && cleanRef.length >= 4) {
    const params: any[] = []
    const refClause = buildReferenceFilter(cleanRef, params)
    params.push(expectedAmount)

    let query = `
      SELECT * FROM pagos
      WHERE ${refClause}
        AND ABS(amount_bs - ?) <= 0.01
        AND used = 0
    `

    if (banco) {
      query += ` AND bank = ?`
      params.push(banco.trim().toUpperCase())
    }

    if (fecha) {
      query += appendDateFilter(fecha, params)
    }

    if (phoneLast4) {
      query += ` ORDER BY CASE WHEN phone_last_digits = ? THEN 0 ELSE 1 END, received_at DESC LIMIT 1`
      params.push(phoneLast4)
    } else {
      query += ` ORDER BY received_at DESC LIMIT 1`
    }

    const candidate = await c.env.DB.prepare(query).bind(...params).first<PagoEntity>()
    if (candidate) {
      pago = candidate
      matchMethod = 'referencia'
    }
  }

  // -------------------------------------------------------------
  // PASO 2 (Cascada / Fallback): Buscar por Últimos 4 Dígitos del Teléfono + Monto
  // (Crucial para Bancamiga y BFC que no emiten número de referencia en el push)
  // -------------------------------------------------------------
  if (!pago && phoneLast4) {
    let query = `
      SELECT * FROM pagos
      WHERE phone_last_digits = ?
        AND ABS(amount_bs - ?) <= 0.01
        AND used = 0
    `
    const params: any[] = [phoneLast4, expectedAmount]

    if (banco) {
      query += ` AND bank = ?`
      params.push(banco.trim().toUpperCase())
    }

    if (fecha) {
      query += appendDateFilter(fecha, params)
    }

    query += ` ORDER BY received_at DESC LIMIT 1`

    const candidate = await c.env.DB.prepare(query).bind(...params).first<PagoEntity>()

    if (candidate) {
      pago = candidate
      matchMethod = 'telefono_monto'
    }
  }

  // Si después de la cascada no encontramos ningún pago disponible
  if (!pago) {
    return c.json(buildNotFoundResponse(cleanRef, phoneLast4, expectedAmount, fecha), 404)
  }

  // Modo solo lectura: confirma disponibilidad sin marcar el pago como utilizado
  if (isDryRun) {
    return c.json({
      verificado: true,
      dry_run: true,
      metodo_coincidencia: matchMethod,
      mensaje: 'Pago disponible encontrado (modo dry_run, no marcado como utilizado)',
      pago: formatVerifiedPago(pago)
    })
  }

  // -------------------------------------------------------------
  // PASO 3: Marcado Atómico como Utilizado (Anti Doble Gasto)
  // -------------------------------------------------------------
  if (!claimId) {
    const updateResult = await c.env.DB.prepare(`
      UPDATE pagos
      SET used = 1, used_at = datetime('now')
      WHERE id = ? AND used = 0
    `).bind(pago.id).run()

    if (Number(updateResult.meta?.changes ?? 0) !== 1) {
      return c.json(buildNotFoundResponse(cleanRef, phoneLast4, expectedAmount, fecha), 404)
    }
  } else {
    let updateChanges = 0
    let hitUniqueClaim = false
    try {
      const updateResult = await c.env.DB.prepare(`
        UPDATE pagos
        SET used = 1, used_at = datetime('now'), claim_id = ?, match_method = ?
        WHERE id = ? AND used = 0
      `).bind(claimId, matchMethod, pago.id).run()
      updateChanges = Number(updateResult.meta?.changes ?? 0)
    } catch (err) {
      if (isMissingClaimColumnError(err)) {
        return c.json({ verificado: false, motivo: MIGRATION_HINT }, 500)
      }
      if (isUniqueClaimConstraintError(err)) {
        hitUniqueClaim = true
      } else {
        throw err
      }
    }

    if (hitUniqueClaim || updateChanges !== 1) {
      const existing = await c.env.DB.prepare(
        `SELECT * FROM pagos WHERE claim_id = ? LIMIT 1`
      ).bind(claimId).first<PagoEntity>()

      if (existing) {
        if (matchesRequestCriteria(existing, criteria)) {
          return c.json(buildIdempotentResponse(existing, cleanRef))
        }
        return c.json({
          verificado: false,
          motivo: 'El claimId ya fue utilizado para un pago diferente'
        }, 409)
      }

      return c.json(buildNotFoundResponse(cleanRef, phoneLast4, expectedAmount, fecha), 404)
    }
  }

  return c.json({
    verificado: true,
    metodo_coincidencia: matchMethod,
    mensaje: 'Pago verificado y marcado como utilizado exitosamente',
    pago: formatVerifiedPago(pago)
  })
})

// Read-only inspection endpoint (does not mark as used)
verifyRoutes.post('/consultar', async (c) => {
  let body: VerifyRequest
  try {
    body = await c.req.json<VerifyRequest>()
  } catch {
    return c.json({ encontrado: false, mensaje: 'JSON inválido' }, 400)
  }

  const { referencia, telefono, telefonoUltimos4, montoEsperado, fecha, banco } = body

  const bodyClaimId =
    typeof body.claimId === 'string' && body.claimId.trim()
      ? body.claimId
      : body.claim_id
  const claimIdResult = normalizeClaimId(bodyClaimId, c.req.header('Idempotency-Key'))
  if (claimIdResult.invalid) {
    return c.json({ encontrado: false, mensaje: 'claimId no puede exceder 128 caracteres' }, 400)
  }
  const claimId = claimIdResult.value

  const expectedAmount = parseExpectedAmount(montoEsperado)
  const phoneLast4 = extractLast4Digits(telefono, telefonoUltimos4)
  const cleanRef = referencia?.trim()

  let pago: PagoEntity | null = null
  let matchMethod: 'referencia' | 'telefono_monto' | string | null = null

  // Paso 0: Por claimId (si se proporciona)
  if (claimId) {
    try {
      pago = await c.env.DB.prepare(
        `SELECT * FROM pagos WHERE claim_id = ? LIMIT 1`
      ).bind(claimId).first<PagoEntity>()
    } catch (err) {
      if (isMissingClaimColumnError(err)) {
        return c.json({ encontrado: false, mensaje: MIGRATION_HINT }, 500)
      }
      throw err
    }
    if (pago) {
      const refMatch = Boolean(
        cleanRef && cleanRef.length >= 4 && matchesReferenceSuffix(pago.reference, cleanRef)
      )
      matchMethod = pago.match_method || (refMatch ? 'referencia' : 'telefono_monto')
    }
  }

  // Cascada Paso 1: Por Referencia (+ monto opcional)
  if (!pago && cleanRef && cleanRef.length >= 4) {
    const params: any[] = []
    const refClause = buildReferenceFilter(cleanRef, params)
    let query = `SELECT * FROM pagos WHERE ${refClause}`

    if (expectedAmount !== null) {
      query += ` AND ABS(amount_bs - ?) <= 0.01`
      params.push(expectedAmount)
    }
    if (banco) {
      query += ` AND bank = ?`
      params.push(banco.trim().toUpperCase())
    }
    if (fecha) {
      query += appendDateFilter(fecha, params)
    }
    if (phoneLast4) {
      query += ` ORDER BY CASE WHEN phone_last_digits = ? THEN 0 ELSE 1 END, received_at DESC LIMIT 1`
      params.push(phoneLast4)
    } else {
      query += ` ORDER BY received_at DESC LIMIT 1`
    }
    pago = await c.env.DB.prepare(query).bind(...params).first<PagoEntity>()
    if (pago) matchMethod = 'referencia'
  }

  // Cascada Paso 2: Por Teléfono + Monto
  if (!pago && phoneLast4 && expectedAmount !== null) {
    let query = `SELECT * FROM pagos WHERE phone_last_digits = ? AND ABS(amount_bs - ?) <= 0.01`
    const params: any[] = [phoneLast4, expectedAmount]
    if (banco) {
      query += ` AND bank = ?`
      params.push(banco.trim().toUpperCase())
    }
    if (fecha) {
      query += appendDateFilter(fecha, params)
    }
    query += ` ORDER BY received_at DESC LIMIT 1`
    pago = await c.env.DB.prepare(query).bind(...params).first<PagoEntity>()
    if (pago) matchMethod = 'telefono_monto'
  }

  if (!pago) {
    return c.json({ encontrado: false, mensaje: 'Pago no encontrado en el sistema' }, 404)
  }

  return c.json({
    encontrado: true,
    metodo_coincidencia: matchMethod,
    usado: pago.used === 1,
    pago: {
      id: pago.id,
      bank: pago.bank,
      amount_bs: pago.amount_bs,
      reference: pago.reference,
      phone_number: pago.phone_number,
      phone_last_digits: pago.phone_last_digits,
      date: pago.date,
      time: pago.time,
      used: pago.used,
      used_at: pago.used_at,
      claim_id: pago.claim_id ?? null,
      received_at: pago.received_at
    }
  })
})
