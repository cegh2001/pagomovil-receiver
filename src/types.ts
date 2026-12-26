export type Bindings = {
  DB: D1Database
  WEBHOOK_SECRET: string
  FORWARD_WEBHOOK_URL?: string
  ENVIRONMENT?: string
}

export type PaymentPayload = {
  id: number
  bank: string
  amount_bs: number
  raw_amount: string
  phone_number?: string | null
  phone_prefix?: string | null
  phone_last_digits?: string | null
  reference?: string | null
  date: string
  time?: string | null
  raw_title: string
  raw_body: string
  received_at: number
}

export type VerifyRequest = {
  referencia?: string
  telefono?: string
  telefonoUltimos4?: string
  montoEsperado?: number | string
  fecha?: string
  banco?: string
  claimId?: string
  claim_id?: string
  dry_run?: boolean
  dryRun?: boolean
}

export type PagoEntity = {
  id: number
  bank: string
  amount_bs: number
  raw_amount: string
  phone_number: string
  phone_prefix: string | null
  phone_last_digits: string | null
  reference: string | null
  date: string
  time: string | null
  raw_title: string | null
  raw_body: string | null
  received_at: number
  used: number
  used_at: string | null
  claim_id?: string | null
  match_method?: 'referencia' | 'telefono_monto' | string | null
  created_at: string
}
